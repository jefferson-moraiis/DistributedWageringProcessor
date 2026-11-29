import type { Socket, TCPSocketListener } from "bun";

/**
 * Minimal TCP proxy used to simulate a PostgreSQL outage: `cut()` drops every
 * open connection and refuses new ones; `restore()` lets traffic through
 * again. The application talks to the proxy exactly as it would to the
 * database, so the failure it sees is a real broken socket, not a mock.
 */
export class TcpProxy {
  private listener: TCPSocketListener<{ upstream?: Socket<unknown>; buffered: Uint8Array[] }> | undefined;
  private readonly clients = new Set<Socket<{ upstream?: Socket<unknown>; buffered: Uint8Array[] }>>();
  private open = true;

  constructor(
    private readonly targetHost: string,
    private readonly targetPort: number,
  ) {}

  get port(): number {
    if (!this.listener) throw new Error("proxy not started");
    return this.listener.port;
  }

  start(): this {
    const proxy = this;
    this.listener = Bun.listen<{ upstream?: Socket<unknown>; buffered: Uint8Array[] }>({
      hostname: "127.0.0.1",
      port: 0,
      socket: {
        open(client) {
          if (!proxy.open) {
            client.end();
            return;
          }
          client.data = { buffered: [] };
          proxy.clients.add(client);
          void Bun.connect({
            hostname: proxy.targetHost,
            port: proxy.targetPort,
            socket: {
              open(upstream) {
                client.data.upstream = upstream as Socket<unknown>;
                for (const chunk of client.data.buffered) upstream.write(chunk);
                client.data.buffered = [];
              },
              data(_upstream, chunk) {
                client.write(chunk);
              },
              close() {
                client.end();
              },
              error() {
                client.end();
              },
            },
          }).catch(() => client.end());
        },
        data(client, chunk) {
          if (client.data.upstream) client.data.upstream.write(chunk);
          else client.data.buffered.push(new Uint8Array(chunk));
        },
        close(client) {
          proxy.clients.delete(client);
          client.data?.upstream?.end();
        },
        error(client) {
          proxy.clients.delete(client);
          client.data?.upstream?.end();
        },
      },
    });
    return this;
  }

  /** Simulates the database going away: existing sockets reset, new ones refused. */
  cut(): void {
    this.open = false;
    for (const client of this.clients) {
      client.data?.upstream?.end();
      client.end();
    }
    this.clients.clear();
  }

  restore(): void {
    this.open = true;
  }

  stop(): void {
    this.cut();
    this.listener?.stop(true);
  }
}
