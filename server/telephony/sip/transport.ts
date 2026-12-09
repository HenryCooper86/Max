/**
 * Where SIP messages come in and go out: a UDP socket, a TCP listener and a
 * TLS listener (RFC 3261 sections 18 and 26.2).
 *
 * Over UDP each datagram is one message. Over TCP and TLS messages are framed
 * by their Content-Length, and a response goes back on the connection its
 * request came in on. The relay also opens connections itself, to a trunk that
 * wants TCP or TLS; a TLS connection checks the server's certificate against
 * the name the relay meant to reach, and is opened only when it has one.
 * Connections are capped in number, per address and in all, and closed when
 * idle, so nobody can hold the relay's sockets open.
 */

import dgram from "node:dgram";
import net from "node:net";
import tls from "node:tls";
import type { Logger } from "../../logger";
import { MAX_DATAGRAM_BYTES, parseMessage, PONG, serialize, StreamFramer, type SipMessage } from "./message";

export type TransportName = "udp" | "tcp" | "tls";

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
/** How long the relay waits for a connection it opens, TLS handshake included. */
const CONNECT_TIMEOUT_MS = 5_000;
/** How long a caller has to finish the TLS handshake. */
const HANDSHAKE_TIMEOUT_MS = 10_000;

export type TlsOptions = {
  /** The relay's certificate (chain) and key, PEM: served on tls: addresses, and shown to a trunk that asks. */
  cert?: Buffer;
  key?: Buffer;
  /** Certificates trusted besides the ones Node.js ships with, PEM: for a PBX with its own CA. */
  ca?: Buffer;
  /** The name a peer's certificate must carry: the trunk's host. Undefined: no TLS connection is opened to it. */
  serverName(peer: Peer): string | undefined;
};

export type Transport = {
  /** Sends a message. Over TCP it goes on an open connection to `peer`, or a new one. Rejects when it cannot. */
  send(message: SipMessage, peer: Peer): Promise<void>;
  /** The addresses actually listened on, with the ports the system chose for port 0. */
  bound(): ListenOn[];
  close(): Promise<void>;
};

/** A connection's key: its transport too, so a message meant for TLS never goes down a plain TCP connection. */
const keyOf = (peer: Peer): string => `${peer.transport}|${peer.address}|${peer.port}`;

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
  tls?: TlsOptions;
  /** Whether a connection from `address` is taken at all: one that is not is closed before any TLS handshake. */
  acceptFrom?(address: string): boolean;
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

  const tlsOptions = options.tls;
  const ca = tlsOptions?.ca ? [...tls.rootCertificates, tlsOptions.ca.toString("utf8")] : undefined;
  const ownCertificate =
    tlsOptions?.cert && tlsOptions.key ? { cert: tlsOptions.cert, key: tlsOptions.key } : undefined;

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

  /** TLS connections still in their handshake, by address and port: they count against the limits too. */
  const handshaking = new Set<string>();
  const handshakingFrom = (address: string): number =>
    [...handshaking].filter((key) => key.startsWith(`${address}|`)).length;
  /** Whether one more connection to or from `address` stays within the limits. */
  const roomFor = (address: string): boolean =>
    connections.size + handshaking.size < limits.maxConnections &&
    (perAddress.get(address) ?? 0) + handshakingFrom(address) < limits.maxConnectionsPerAddress;
  /** Whether a connection someone opened to the relay is taken. */
  const welcome = (address: string): boolean =>
    !closing && address !== "" && roomFor(address) && (options.acceptFrom?.(address) ?? true);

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
      const transport = where.transport;
      const accept = (socket: net.Socket): void => {
        const address = plainAddress(socket.remoteAddress ?? "");
        const port = socket.remotePort ?? 0;
        handshaking.delete(`${address}|${port}`);
        if (!welcome(address)) {
          socket.destroy();
          return;
        }
        adopt(socket, { transport, address, port });
      };
      let server: net.Server;
      if (transport === "tls") {
        if (!ownCertificate) throw new Error("a tls: address needs a certificate and key");
        server = tls.createServer({ ...ownCertificate, handshakeTimeout: HANDSHAKE_TIMEOUT_MS }, accept);
        // Turned away before the handshake, so a stranger learns nothing, not even the certificate.
        server.on("connection", (socket: net.Socket) => {
          const address = plainAddress(socket.remoteAddress ?? "");
          if (!welcome(address)) {
            socket.destroy();
            return;
          }
          const key = `${address}|${socket.remotePort ?? 0}`;
          handshaking.add(key);
          socket.once("close", () => handshaking.delete(key));
        });
        server.on("tlsClientError", (error, socket) => {
          log.debug("SIP TLS handshake failed", { message: error.message, address: socket.remoteAddress });
          socket.destroy();
        });
      } else {
        server = net.createServer(accept);
      }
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
        transport,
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
      let socket: net.Socket;
      if (peer.transport === "tls") {
        const name = tlsOptions?.serverName(peer);
        if (!name) return reject(new Error("no name to check the SIP peer's certificate against"));
        socket = tls.connect({
          host: peer.address,
          port: peer.port,
          // SNI carries host names only; the certificate is checked against the name either way.
          ...(net.isIP(name) ? {} : { servername: name }),
          checkServerIdentity: (_host, certificate) => tls.checkServerIdentity(name, certificate),
          ...(ca ? { ca } : {}),
          ...(ownCertificate ?? {})
        });
      } else {
        socket = net.connect({ host: peer.address, port: peer.port });
      }
      const ready = peer.transport === "tls" ? "secureConnect" : "connect";
      const timer = setTimeout(() => {
        socket.destroy();
        reject(new Error("the SIP connection timed out"));
      }, CONNECT_TIMEOUT_MS);
      timer.unref?.();
      socket.once("error", (error) => {
        clearTimeout(timer);
        reject(error);
      });
      socket.once(ready, () => {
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
