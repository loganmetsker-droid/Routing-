import { IoAdapter } from '@nestjs/platform-socket.io';
import type { ServerOptions } from 'socket.io';

export class RootNamespaceRejectingIoAdapter extends IoAdapter {
  override createIOServer(port: number, options?: ServerOptions) {
    const server = super.createIOServer(port, options);
    // Socket.IO creates `/` even when Nest registers only named gateways.
    server.of('/').use((_client, next) => next(new Error('Namespace unavailable')));
    return server;
  }
}
