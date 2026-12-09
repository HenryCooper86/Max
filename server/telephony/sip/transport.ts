/**
 * Where SIP messages come in and go out: a UDP socket and a TCP listener
 * (RFC 3261 section 18).
 *
 * Over UDP each datagram is one message. Over TCP messages are framed by
 * their Content-Length, and a response goes back on the connection its
 * request came in on. The relay also opens TCP connections itself, to a trunk
 * that wants TCP. Connections are capped in number, per address and in all,
 * and closed when idle, so nobody can hold the relay's sockets open.
 */

import dgram from "node:dgram";
import net from "node:net";
import type { Logger } from "../../logger";
import { MAX_DATAGRAM_BYTES, parseMessage, PONG, serialize, StreamFramer, type SipMessage } from "./message";

export type TransportName = "udp" | "tcp";

/** Where a message came from, or where one goes. */
export type Peer = { transport: TransportName; address: string; port: number };

export type ListenOn = { transport: TransportName; host: string; port: number };

export type TransportLimits = {
  /** Open TCP connections in all, and from one address. */
  maxConnections: number;
  maxConnectionsPerAddress: number;
  /** A TCP connection with no traffic for this long is closed. */
  idleMs: number;
};

const DEFAULT_LIMITS: TransportLimits = { maxConnections: 256, maxConnectionsPerAddress: 16, idleMs: 5 * 60_000 };
/** How long the relay waits for a TCP connection it opens. */
const CONNECT_TIMEOUT_MS = 5_000;

export type Transport = {
  /** Sends a message. Over TCP it goes on an open connection to `peer`, or a new one. Rejects when it cannot. */
  send(message: SipMessage, peer: Peer): Promise<void>;
  /** The addresses actually listened on, with the ports the system chose for port 0. */
  bound(): ListenOn[];
  close(): Promise<void>;
};

const keyOf = (peer: { address: string; port: number }): string => `${peer.address}|${peer.port}`;

/** Strips the IPv4-mapped IPv6 prefix Node puts on addresses of dual-stack sockets. */
function plainAddress(address: string): string {
  return address.startsWith("::ffff:") && address.includes(".") ? address.slice(7) : address;
}

export async function createTransport(options: {
  listen: ListenOn[];
  /** A message that arrived. `peer` is the address it came from: over TCP, the connection's other end. */
  onMessage(message: SipMessage, peer: Peer): void;
  log: Logger;
  limits?: Partial<TransportLimits>;
}): Promise<Transport> {
  const limits = { ...DEFAULT_LIMITS, ...options.limits };
  const { log } = options;
  const udpSockets: dgram.Socket[] = [];
  const tcpServers: net.Server[] = [];
  const boundTo: ListenOn[] = [];
  /** Open TCP connections, by the address and port of their other end. */
  const connections = new Map<string, net.Socket>();
  const perAddress = new Map<string, number>();
  let closing = false;

  const adopt = (socket: net.Socket, peer: Peer): void => {
    const key = keyOf(peer);
    connections.set(key, socket);
    perAddress.set(peer.address, (perAddress.get(peer.address) ?? 0) + 1);
    const framer = new StreamFramer();
    socket.setNoDelay(true);
    socket.setTimeout(limits.idleMs, () => socket.destroy());
    socket.on("data", (chunk: Buffer) => {
      const { messages, ping, broken } = framer.push(chunk);
      if (ping && !socket.destroyed) socket.write(PONG);
      for (const message of messages) options.onMessage(message, peer);
      if (broken) {
        log.warn("closed a SIP connection that sent something other than SIP", { address: peer.address });
        socket.destroy();
      }
    });
    socket.on("error", () => socket.destroy());
    socket.on("close", () => {
      if (connections.get(key) === socket) connections.delete(key);
      const left = (perAddress.get(peer.address) ?? 1) - 1;
      if (left > 0) perAddress.set(peer.address, left);
      else perAddress.delete(peer.address);
    });
  };

  /** Whether one more connection to or from `address` stays within the limits. */
  const roomFor = (address: string): boolean =>
    connections.size < limits.maxConnections && (perAddress.get(address) ?? 0) < limits.maxConnectionsPerAddress;

  for (const where of options.listen) {
    if (where.transport === "udp") {
      const socket = dgram.createSocket({ type: where.host.includes(":") ? "udp6" : "udp4" });
      socket.on("message", (data, info) => {
        if (data.length > MAX_DATAGRAM_BYTES) return;
        // A lone keep-alive (RFC 5626 section 4.4.2 uses STUN; many devices send CRLF): nothing to answer.
        if (data.length <= 4 && data.toString("latin1").trim() === "") return;
        const message = parseMessage(data);
        if (message)
          options.onMessage(message, { transport: "udp", address: plainAddress(info.address), port: info.port });
      });
      socket.on("error", (error) => log.warn("SIP UDP socket error", { message: error.message }));
      await new Promise<void>((resolve, reject) => {
        socket.once("error", reject);
        socket.bind(where.port, where.host, () => {
          socket.off("error", reject);
          resolve();
        });
      });
      udpSockets.push(socket);
      boundTo.push({ transport: "udp", host: where.host, port: socket.address().port });
    } else {
      const server = net.createServer((socket) => {
        const address = plainAddress(socket.remoteAddress ?? "");
        const port = socket.remotePort ?? 0;
        if (closing || !address || !roomFor(address)) {
          socket.destroy();
          return;
        }
        adopt(socket, { transport: "tcp", address, port });
      });
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(where.port, where.host, () => {
          server.off("error", reject);
          resolve();
        });
      });
      tcpServers.push(server);
      const address = server.address();
      boundTo.push({
        transport: "tcp",
        host: where.host,
        port: typeof address === "object" && address ? address.port : where.port
      });
    }
  }

  const udpFor = (address: string): dgram.Socket | undefined =>
    udpSockets.find((socket) => (socket.address().family === "IPv6") === address.includes(":")) ?? udpSockets[0];

  const connect = (peer: Peer): Promise<net.Socket> =>
    new Promise((resolve, reject) => {
      if (closing) return reject(new Error("the SIP transport is closed"));
      if (!roomFor(peer.address)) return reject(new Error("too many SIP connections"));
      const socket = net.connect({ host: peer.address, port: peer.port });
      const timer = setTimeout(() => {
        socket.destroy();
        reject(new Error("the SIP connection timed out"));
      }, CONNECT_TIMEOUT_MS);
      timer.unref?.();
      socket.once("error", (error) => {
        clearTimeout(timer);
        reject(error);
      });
      socket.once("connect", () => {
        clearTimeout(timer);
        adopt(socket, peer);
        resolve(socket);
      });
    });

  return {
    async send(message, peer) {
      const bytes = serialize(message);
      if (peer.transport === "udp") {
        const socket = udpFor(peer.address);
        if (!socket) throw new Error("SIP is not listening on UDP");
        await new Promise<void>((resolve, reject) =>
          socket.send(bytes, peer.port, peer.address, (error) => (error ? reject(error) : resolve()))
        );
        return;
      }
      const open = connections.get(keyOf(peer));
      const socket = open && !open.destroyed ? open : await connect(peer);
      await new Promise<void>((resolve, reject) => socket.write(bytes, (error) => (error ? reject(error) : resolve())));
    },
    bound: () => [...boundTo],
    async close() {
      if (closing) return;
      closing = true;
      for (const socket of connections.values()) socket.destroy();
      await Promise.all([
        ...udpSockets.map((socket) => new Promise<void>((resolve) => socket.close(() => resolve()))),
        ...tcpServers.map((server) => new Promise<void>((resolve) => server.close(() => resolve())))
      ]);
    }
  };
}
