import { request as httpRequest } from 'http';
import { request as httpsRequest, type RequestOptions } from 'https';
import { Readable } from 'stream';
import { checkOutboundWebhookResolvedUrl, checkOutboundWebhookUrl, isStrictWebhookEnvironment, type WebhookDnsLookup } from './outbound-webhook-url.util';

export type StartedWebhookRequest = {
  /** Resolves once the request body has been handed to the socket, not when the receiver responds. */
  sent: Promise<void>;
  response: Promise<Response>;
};

/** Validate and pin DNS before taking an organization service lock. */
export async function preparePinnedWebhook(
  rawUrl: string,
  env: NodeJS.ProcessEnv = process.env,
  dependencies: { lookup?: WebhookDnsLookup; request?: typeof httpsRequest } = {},
): Promise<(init: RequestInit) => StartedWebhookRequest> {
  const strict = isStrictWebhookEnvironment(env);
  const target = strict
    ? await checkOutboundWebhookResolvedUrl(rawUrl, env, dependencies.lookup)
    : checkOutboundWebhookUrl(rawUrl, env);
  if (target.allowed === false) throw new Error(target.reason);
  const address = target.addresses?.[0];
  if (strict && !address) throw new Error('Webhook destination has no validated address');
  const url = new URL(target.normalizedUrl);

  return (init) => {
    if (init.signal?.aborted) throw new Error('Webhook request aborted');
    if (typeof init.body !== 'string') throw new Error('Webhook body must be serialized JSON');
    const headers = Object.fromEntries(new Headers(init.headers).entries());
    const options: RequestOptions = {
      method: 'POST', headers, agent: false, rejectUnauthorized: true,
      maxHeaderSize: 16384, signal: init.signal ?? undefined,
      ...(strict ? {
        // Node may request either a single address or all addresses. Both stay pinned.
        lookup: ((_host: string, lookupOptions: any, callback: any) => {
          if (lookupOptions?.all) callback(null, [address]);
          else callback(null, address!.address, address!.family);
        }) as RequestOptions['lookup'],
      } : {}),
    };
    let resolveSent!: () => void;
    let rejectSent!: (error: Error) => void;
    const sent = new Promise<void>((resolve, reject) => {
      resolveSent = resolve; rejectSent = reject;
    });
    const response = new Promise<Response>((resolve, reject) => {
      try {
        const request = dependencies.request ?? (url.protocol === 'https:' ? httpsRequest : httpRequest);
        const req = request(url, options, incoming => {
          const responseHeaders = new Headers();
          for (const [key, value] of Object.entries(incoming.headers)) {
            if (Array.isArray(value)) value.forEach(item => responseHeaders.append(key, item));
            else if (value !== undefined) responseHeaders.set(key, value);
          }
          const status = incoming.statusCode ?? 502;
          const bodyless = [204, 205, 304].includes(status);
          if (bodyless) incoming.resume();
          resolve(new Response(bodyless ? null : Readable.toWeb(incoming) as ReadableStream<Uint8Array>, { status, headers: responseHeaders }));
        });
        req.once('finish', resolveSent);
        req.once('error', (error) => { rejectSent(error); reject(error); });
        req.end(init.body);
      } catch (error) {
        const failure = error instanceof Error ? error : new Error(String(error));
        rejectSent(failure); reject(failure);
      }
    });
    // A caller may wait on the send boundary before observing the response.
    // Attach handlers immediately so an early socket error is not unhandled.
    void sent.catch(() => undefined);
    void response.catch(() => undefined);
    return { sent, response };
  };
}

/** Fresh socket, pinned lookup, original hostname/SNI, normal TLS verification, no redirects. */
export async function fetchPinnedWebhook(
  rawUrl: string,
  init: RequestInit,
  env: NodeJS.ProcessEnv = process.env,
  dependencies: { lookup?: WebhookDnsLookup; request?: typeof httpsRequest } = {},
): Promise<Response> {
  const start = await preparePinnedWebhook(rawUrl, env, dependencies);
  return start(init).response;
}
