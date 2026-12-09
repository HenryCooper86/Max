import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { isPublicAddress, sipSettingsFromEnv, sourceAllowed } from "../server/telephony/sip/settings";
import { testCertificates } from "./support/sip-phone";

let certificates: ReturnType<typeof testCertificates>;
beforeAll(() => {
  certificates = testCertificates();
});
afterAll(() => certificates.dispose());

describe("SIP settings", () => {
  it("leaves SIP off without SIP_LISTEN", () => {
    expect(sipSettingsFromEnv({})).toEqual({ problems: [], warnings: [] });
  });

  it("reads where to listen, and leaves out what is wrong", () => {
    const { settings, problems } = sipSettingsFromEnv({
      SIP_LISTEN: "udp:0.0.0.0:5060, tcp:[::]:5060, tls:0.0.0.0:5061, udp:example.com:5060, sctp:1.2.3.4:5060",
      SIP_ALLOWED_SOURCES: "203.0.113.7"
    });
    expect(settings!.listen).toEqual([
      { transport: "udp", host: "0.0.0.0", port: 5060 },
      { transport: "tcp", host: "::", port: 5060 }
    ]);
    expect(problems).toHaveLength(3);
    expect(problems[0]).toContain("tls:0.0.0.0:5061 needs SIP_TLS_CERT and SIP_TLS_KEY");
  });

  it("is off when no listen address can be used", () => {
    const { settings, problems } = sipSettingsFromEnv({ SIP_LISTEN: "tls:0.0.0.0:5061" });
    expect(settings).toBeUndefined();
    expect(problems.at(-1)).toContain("SIP is off");
  });

  it("takes defaults: G.711 and Opus, 100 calls of RTP ports, 20 lines", () => {
    const { settings, warnings } = sipSettingsFromEnv({ SIP_LISTEN: "udp:0.0.0.0:5060" });
    expect(settings).toMatchObject({
      codecs: ["opus", "pcmu", "pcma"],
      rtpPorts: { min: 10_000, max: 10_199 },
      maxCalls: 20
    });
    // Nobody is allowed until someone is named: SIP scanners find port 5060 within minutes.
    expect(warnings[0]).toContain("SIP_ALLOWED_SOURCES is not set");
    expect(sourceAllowed(settings!, "203.0.113.7")).toBe(false);
  });

  it("allows only the addresses and ranges named, IPv4 and IPv6", () => {
    const { settings, problems } = sipSettingsFromEnv({
      SIP_LISTEN: "udp:0.0.0.0:5060",
      SIP_ALLOWED_SOURCES: "203.0.113.0/24, 198.51.100.9, 2001:db8::/32, nonsense, 10.0.0.0/33, 1.2.3.4/8/1"
    });
    expect(problems).toHaveLength(3);
    expect(settings!.allowedSourceCount).toBe(3);
    expect(sourceAllowed(settings!, "203.0.113.200")).toBe(true);
    expect(sourceAllowed(settings!, "::ffff:203.0.113.5")).toBe(true);
    expect(sourceAllowed(settings!, "198.51.100.9")).toBe(true);
    expect(sourceAllowed(settings!, "198.51.100.10")).toBe(false);
    expect(sourceAllowed(settings!, "2001:db8::1")).toBe(true);
    expect(sourceAllowed(settings!, "2001:db9::1")).toBe(false);
    expect(sourceAllowed(settings!, "not an address")).toBe(false);
  });

  it("reads the RTP ports, codecs, public address, secret and call limit", () => {
    const { settings, problems, warnings } = sipSettingsFromEnv({
      SIP_LISTEN: "udp:0.0.0.0:5060",
      SIP_ALLOWED_SOURCES: "203.0.113.7",
      SIP_RTP_PORTS: "20001-20100",
      SIP_CODECS: "PCMA, g729, pcmu, pcma",
      SIP_PUBLIC_ADDRESS: "203.0.113.5",
      SIP_INBOUND_SECRET: "short",
      TELEPHONY_MAX_CALLS: "5"
    });
    expect(settings).toMatchObject({
      rtpPorts: { min: 20_002, max: 20_100 },
      codecs: ["pcma", "pcmu"],
      publicAddress: "203.0.113.5",
      inboundSecret: "short",
      maxCalls: 5
    });
    expect(problems).toEqual(["SIP_CODECS: g729 is not one of opus, pcmu, pcma"]);
    expect(warnings[0]).toContain("SIP_INBOUND_SECRET is short");
  });

  it("refuses RTP ports below 1024, a backwards range, and a host name as the public address", () => {
    for (const ports of ["80-90", "20000-10000", "lots"]) {
      const { settings, problems } = sipSettingsFromEnv({ SIP_LISTEN: "udp:0.0.0.0:5060", SIP_RTP_PORTS: ports });
      expect(settings!.rtpPorts, ports).toEqual({ min: 10_000, max: 10_199 });
      expect(problems[0], ports).toContain("SIP_RTP_PORTS");
    }
    const { settings, problems } = sipSettingsFromEnv({
      SIP_LISTEN: "udp:0.0.0.0:5060",
      SIP_PUBLIC_ADDRESS: "voice.example.com"
    });
    expect(settings!.publicAddress).toBeUndefined();
    expect(problems[0]).toContain("SIP_PUBLIC_ADDRESS");
  });

  it("reads the trunk, its credentials, registration and the caller ID", () => {
    const { settings, problems, warnings } = sipSettingsFromEnv({
      SIP_LISTEN: "udp:0.0.0.0:5060,tcp:0.0.0.0:5060",
      SIP_TRUNK: "sip:trunk.example.com:5080;transport=tcp",
      SIP_USERNAME: "relay",
      SIP_PASSWORD: "p@ss word",
      SIP_REGISTER: "on",
      SIP_CALLER_ID: "+14155550199"
    });
    expect(problems).toEqual([]);
    expect(settings).toMatchObject({
      trunk: {
        host: "trunk.example.com",
        port: 5080,
        transport: "tcp",
        username: "relay",
        password: "p@ss word",
        register: true
      },
      callerId: "+14155550199"
    });
    // The trunk's own addresses may send requests, so no warning that nobody can.
    expect(warnings).toEqual([]);
    expect(
      sipSettingsFromEnv({ SIP_LISTEN: "udp:0.0.0.0:5060", SIP_TRUNK: "sip:203.0.113.7" }).settings!.trunk
    ).toEqual({
      host: "203.0.113.7",
      transport: "udp",
      register: false
    });
  });

  it("leaves out a trunk, credentials or registration that are wrong", () => {
    const problemsOf = (env: Record<string, string>) =>
      sipSettingsFromEnv({ SIP_LISTEN: "udp:0.0.0.0:5060", ...env }).problems;
    expect(problemsOf({ SIP_TRUNK: "trunk.example.com" })[0]).toContain("must look like sip:");
    expect(problemsOf({ SIP_TRUNK: "sips:trunk.example.com" })[0]).toContain("SIP_LISTEN has no tls address");
    expect(problemsOf({ SIP_TRUNK: "sips:trunk.example.com;transport=tcp" })[0]).toContain("goes over TLS, not tcp");
    expect(problemsOf({ SIP_TRUNK: "sip:bad_host!.example" })[0]).toContain("is not a host");
    expect(problemsOf({ SIP_TRUNK: "sip:trunk.example.com;transport=sctp" })[0]).toContain("must be udp, tcp or tls");
    expect(problemsOf({ SIP_TRUNK: "sip:trunk.example.com;transport=tcp" })[0]).toContain("SIP_LISTEN has no tcp");
    expect(problemsOf({ SIP_TRUNK: "sip:t.example.com", SIP_USERNAME: "relay" })).toEqual([
      "SIP_USERNAME is set without SIP_PASSWORD"
    ]);
    expect(problemsOf({ SIP_PASSWORD: "secret" })[0]).toContain("without SIP_USERNAME");
    expect(problemsOf({ SIP_USERNAME: "has space", SIP_PASSWORD: "x" })[0]).toContain("SIP_USERNAME must be");
    expect(problemsOf({ SIP_REGISTER: "yes" })[0]).toBe("SIP_REGISTER must be on or off");
    expect(problemsOf({ SIP_REGISTER: "on" })[0]).toContain("needs SIP_TRUNK");
    expect(problemsOf({ SIP_REGISTER: "on", SIP_TRUNK: "sip:t.example.com" })[0]).toContain(
      "needs SIP_USERNAME and SIP_PASSWORD"
    );
    expect(problemsOf({ SIP_CALLER_ID: "+1 415 555" })[0]).toContain("SIP_CALLER_ID");
    const { settings } = sipSettingsFromEnv({
      SIP_LISTEN: "udp:0.0.0.0:5060",
      SIP_TRUNK: "sip:t.example.com",
      SIP_REGISTER: "on",
      SIP_CALLER_ID: "nope nope"
    });
    expect(settings!.trunk!.register).toBe(false);
    expect(settings!.callerId).toBeUndefined();
  });

  it("tells public addresses from private ones", () => {
    for (const address of ["203.0.113.5", "8.8.8.8", "2001:db8::1"])
      expect(isPublicAddress(address), address).toBe(true);
    for (const address of [
      "10.1.2.3",
      "192.168.1.1",
      "172.20.0.1",
      "127.0.0.1",
      "100.64.1.1",
      "::1",
      "fd00::1",
      "fe80::1"
    ])
      expect(isPublicAddress(address), address).toBe(false);
  });

  it("listens on TLS with a certificate and key, from files or as PEM", () => {
    const { loopback } = certificates;
    const fromFiles = sipSettingsFromEnv({
      SIP_LISTEN: "udp:0.0.0.0:5060,tls:0.0.0.0:5061",
      SIP_ALLOWED_SOURCES: "203.0.113.7",
      SIP_TLS_CERT: loopback.certPath,
      SIP_TLS_KEY: loopback.keyPath
    });
    expect(fromFiles.problems).toEqual([]);
    expect(fromFiles.settings!.listen.map((where) => where.transport)).toEqual(["udp", "tls"]);
    expect(fromFiles.settings!.tls).toEqual({ cert: loopback.cert, key: loopback.key });
    expect(fromFiles.settings!.srtp).toBe("optional");

    // PEM in the variable itself, with its line breaks written as \n as some hosts need.
    const inline = sipSettingsFromEnv({
      SIP_LISTEN: "tls:0.0.0.0:5061",
      SIP_ALLOWED_SOURCES: "203.0.113.7",
      SIP_TLS_CERT: loopback.cert.toString().replace(/\n/g, "\\n"),
      SIP_TLS_KEY: loopback.key.toString(),
      SIP_TLS_CA: loopback.certPath
    });
    expect(inline.problems).toEqual([]);
    expect(inline.settings!.tls?.cert?.toString()).toBe(loopback.cert.toString());
    expect(inline.settings!.tls?.ca).toEqual(loopback.cert);
  });

  it("reports TLS files that are missing, unreadable or do not match", () => {
    const { loopback, other } = certificates;
    const problemsOf = (env: Record<string, string>) =>
      sipSettingsFromEnv({ SIP_LISTEN: "udp:0.0.0.0:5060", SIP_ALLOWED_SOURCES: "203.0.113.7", ...env }).problems;
    expect(problemsOf({ SIP_TLS_CERT: loopback.certPath })).toEqual(["SIP_TLS_CERT is set without SIP_TLS_KEY"]);
    expect(problemsOf({ SIP_TLS_KEY: loopback.keyPath })).toEqual(["SIP_TLS_KEY is set without SIP_TLS_CERT"]);
    expect(problemsOf({ SIP_TLS_CERT: "/nowhere/cert.pem", SIP_TLS_KEY: loopback.keyPath })[0]).toContain(
      "could not be read (ENOENT)"
    );
    expect(problemsOf({ SIP_TLS_CERT: loopback.certPath, SIP_TLS_KEY: other.keyPath })[0]).toContain(
      "SIP_TLS_CERT and SIP_TLS_KEY cannot be used together"
    );
    expect(problemsOf({ SIP_TLS_CA: "-----BEGIN CERTIFICATE-----\nnot one\n-----END CERTIFICATE-----" })).toEqual([
      "SIP_TLS_CA is not a PEM certificate"
    ]);
  });

  it("reads SIP_SRTP, and treats a value it does not know as required", () => {
    const { loopback } = certificates;
    const srtpOf = (value: string, listen = "tls:0.0.0.0:5061") =>
      sipSettingsFromEnv({
        SIP_LISTEN: listen,
        SIP_ALLOWED_SOURCES: "203.0.113.7",
        SIP_TLS_CERT: loopback.certPath,
        SIP_TLS_KEY: loopback.keyPath,
        SIP_SRTP: value
      });
    expect(srtpOf("off").settings!.srtp).toBe("off");
    expect(srtpOf("Required").settings!.srtp).toBe("required");
    expect(srtpOf("requird")).toMatchObject({
      settings: { srtp: "required" },
      problems: ["SIP_SRTP must be required, optional or off; it is treated as required"]
    });
    expect(srtpOf("required", "udp:0.0.0.0:5060").problems).toEqual([
      "SIP_SRTP=required needs a tls: address in SIP_LISTEN: SDES keys go only over TLS"
    ]);
  });

  it("takes a TLS trunk, on port 5061 unless it says otherwise", () => {
    const { loopback } = certificates;
    const trunkOf = (trunk: string) =>
      sipSettingsFromEnv({
        SIP_LISTEN: "tls:0.0.0.0:5061",
        SIP_TLS_CERT: loopback.certPath,
        SIP_TLS_KEY: loopback.keyPath,
        SIP_TRUNK: trunk
      });
    expect(trunkOf("sips:trunk.example.com").settings!.trunk).toEqual({
      host: "trunk.example.com",
      transport: "tls",
      register: false
    });
    expect(trunkOf("sip:203.0.113.7:5081;transport=tls").settings!.trunk).toMatchObject({
      port: 5081,
      transport: "tls"
    });
  });
});
