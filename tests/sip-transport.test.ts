import dgram from "node:dgram";
import net from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import {
  header,
  parseMessage,
  responseTo,
  serialize,
  type SipMessage,
  type SipRequest
} from "../server/telephony/sip/message";
import { createTransport, type Peer, type Transport } from "../server/telephony/sip/transport";

const quiet = { debug() {}, info() {}, warn() {}, error() {} };
let open: Transport | undefined;
const sockets: (net.Socket | dgram.Socket)[] = [];

afterEach(async () => {
  for (const socket of sockets.splice(0)) {
    if (socket instanceof net.Socket) socket.destroy();
    else socket.close();
  }
  await open?.close();
  open = undefined;
});

function options(seq: number, transport = "UDP"): SipRequest {
  return {
    type: "request",
    method: "OPTIONS",
    uri: "sip:max@127.0.0.1",
    headers: [
      ["via", `SIP/2.0/${transport} 127.0.0.1;branch=z9hG4bKt${seq};rport`],
      ["from", "<sip:test@127.0.0.1>;tag=1"],
      ["to", "<sip:max@127.0.0.1>"],
      ["call-id", "transport@127.0.0.1"],
      ["cseq", `${seq} OPTIONS`]
    ],
    body: Buffer.alloc(0)
  };
}

async function start(limits?: { maxConnectionsPerAddress?: number; idleMs?: number }) {
  const received: { message: SipMessage; peer: Peer }[] = [];
  open = await createTransport({
    listen: [
      { transport: "udp", host: "127.0.0.1", port: 0 },
      { transport: "tcp", host: "127.0.0.1", port: 0 }
    ],
    onMessage: (message, peer) => received.push({ message, peer }),
    log: quiet,
    limits
  });
  const port = (name: "udp" | "tcp") => open!.bound().find((where) => where.transport === name)!.port;
  return { transport: open, received, udpPort: port("udp"), tcpPort: port("tcp") };
}

const until = async (check: () => boolean, ms = 2000): Promise<void> => {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error("timed out waiting");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
};

const connectTo = (port: number): Promise<net.Socket> =>
  new Promise((resolve, reject) => {
    const socket = net.connect({ host: "127.0.0.1", port }, () => resolve(socket));
    socket.on("error", reject);
    sockets.push(socket);
  });

describe("the SIP transport", () => {
  it("takes datagrams, drops what is not SIP, and answers to the sender's address", async () => {
    const { transport, received, udpPort } = await start();
    const client = dgram.createSocket("udp4");
    sockets.push(client);
    await new Promise<void>((resolve) => client.bind(0, "127.0.0.1", resolve));
    const replies: Buffer[] = [];
    client.on("message", (data) => replies.push(data));
    client.send(Buffer.from("\r\n\r\n"), udpPort, "127.0.0.1");
    client.send(Buffer.from("not sip at all"), udpPort, "127.0.0.1");
    client.send(serialize(options(1)), udpPort, "127.0.0.1");
    await until(() => received.length === 1);
    const [{ message, peer }] = received as [{ message: SipRequest; peer: Peer }];
    expect(peer).toEqual({ transport: "udp", address: "127.0.0.1", port: client.address().port });
    await transport.send(responseTo(message, 200, { toTag: "t" }), peer);
    await until(() => replies.length === 1);
    expect(parseMessage(replies[0]!)).toMatchObject({ type: "response", status: 200 });
  });

  it("frames a TCP stream, answers pings, and replies on the same connection", async () => {
    const { transport, received, tcpPort } = await start();
    const socket = await connectTo(tcpPort);
    let back = Buffer.alloc(0);
    socket.on("data", (chunk: Buffer) => (back = Buffer.concat([back, chunk])));
    const bytes = Buffer.concat([serialize(options(1, "TCP")), Buffer.from("\r\n\r\n"), serialize(options(2, "TCP"))]);
    for (let i = 0; i < bytes.length; i += 50) socket.write(bytes.subarray(i, i + 50));
    await until(() => received.length === 2);
    expect(received.map((entry) => header(entry.message, "cseq"))).toEqual(["1 OPTIONS", "2 OPTIONS"]);
    await until(() => back.toString() === "\r\n");
    await transport.send(responseTo(received[1]!.message as SipRequest, 200, { toTag: "t" }), received[1]!.peer);
    await until(() => back.toString().includes("SIP/2.0 200 OK"));
  });

  it("closes a connection that sends something other than SIP", async () => {
    const { tcpPort } = await start();
    const socket = await connectTo(tcpPort);
    const closed = new Promise<void>((resolve) => socket.on("close", () => resolve()));
    socket.write("GET / HTTP/1.1\r\nHost: relay\r\n\r\n");
    await closed;
  });

  it("refuses more connections from one address than the limit", async () => {
    const { tcpPort } = await start({ maxConnectionsPerAddress: 2 });
    await connectTo(tcpPort);
    await connectTo(tcpPort);
    const third = await connectTo(tcpPort);
    await new Promise<void>((resolve) => third.on("close", () => resolve()));
  });

  it("closes an idle connection", async () => {
    const { tcpPort } = await start({ idleMs: 50 });
    const socket = await connectTo(tcpPort);
    await new Promise<void>((resolve) => socket.on("close", () => resolve()));
  });

  it("opens a TCP connection itself to send, and hears the answer on it", async () => {
    const { transport, received } = await start();
    const server = net.createServer((socket) => {
      socket.once("data", (data) => {
        const request = parseMessage(data) as SipRequest;
        socket.write(serialize(responseTo(request, 200, { toTag: "far" })));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as net.AddressInfo).port;
    try {
      await transport.send(options(9, "TCP"), { transport: "tcp", address: "127.0.0.1", port });
      await until(() => received.length === 1);
      expect(received[0]!.message).toMatchObject({ type: "response", status: 200 });
      expect(received[0]!.peer).toEqual({ transport: "tcp", address: "127.0.0.1", port });
    } finally {
      await transport.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("fails to send to a TCP address nobody listens on", async () => {
    const { transport } = await start();
    const probe = net.createServer();
    await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
    const port = (probe.address() as net.AddressInfo).port;
    await new Promise<void>((resolve) => probe.close(() => resolve()));
    await expect(transport.send(options(3, "TCP"), { transport: "tcp", address: "127.0.0.1", port })).rejects.toThrow();
  });
});
