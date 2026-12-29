import { Injectable, type ExecutionContext } from '@nestjs/common';
import { GqlExecutionContext } from '@nestjs/graphql';
import { ThrottlerGuard } from '@nestjs/throttler';

/** Keep the configured throttle policy identical across REST and GraphQL. */
@Injectable()
export class RequestThrottlerGuard extends ThrottlerGuard {
  protected getRequestResponse(context: ExecutionContext) {
    if (context.getType<string>() === 'ws') {
      const { handshake } = context.switchToWs().getClient();
      // Use the connection address, never a field in the event payload.
      return { req: { ip: handshake.address, headers: handshake.headers }, res: {} };
    }
    if (context.getType<string>() === 'graphql') {
      const { req, res } = GqlExecutionContext.create(context).getContext();
      return { req, res };
    }
    return super.getRequestResponse(context);
  }
}
