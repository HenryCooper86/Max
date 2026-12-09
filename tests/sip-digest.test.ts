import { describe, expect, it } from "vitest";
import {
  authorize,
  createVerifier,
  parseChallenge,
  parseCredentials,
  strongestChallenge,
  type DigestChallenge
} from "../server/telephony/sip/digest.js";

function field(header: string, name: string): string | undefined {
  return new RegExp(`${name}="?([^",]*)"?`).exec(header)?.[1];
}

describe("published vectors", () => {
  it("matches RFC 2617 section 3.5", () => {
    const challenge = parseChallenge(
      'Digest realm="testrealm@host.com", qop="auth,auth-int", nonce="dcd98b7102dd2f0e8b11d0f600bfb0c093", opaque="5ccc069c403ebaf9f0171e9517f40e41"'
    )!;
    const header = authorize({
      challenge,
      method: "GET",
      uri: "/dir/index.html",
      username: "Mufasa",
      password: "Circle Of Life",
      nc: 1,
      cnonce: "0a4f113b"
    });
    expect(field(header, "response")).toBe("6629fae49393a05397450978507c4ef1");
    expect(header).toContain("nc=00000001");
    expect(header).toContain('opaque="5ccc069c403ebaf9f0171e9517f40e41"');
  });

  it("matches RFC 7616 section 3.9.1 for MD5 and SHA-256", () => {
    const base = {
      realm: "http-auth@example.org",
      nonce: "7ypf/xlj9XXwfDPEoM4URrv/xwf94BcCAzFZH4GiTo0v",
      qop: ["auth"],
      stale: false
    };
    const run = (algorithm: DigestChallenge["algorithm"]) =>
      field(
        authorize({
          challenge: { ...base, algorithm },
          method: "GET",
          uri: "/dir/index.html",
          username: "Mufasa",
          password: "Circle of Life",
          nc: 1,
          cnonce: "f2/wE4q74E6zIJEtWaHKaf5wv/H5QzzpXusqGemxURZJ"
        }),
        "response"
      );
    expect(run("MD5")).toBe("8ca523f5e9506fed4657c9700eebdbec");
    expect(run("SHA-256")).toBe("753927fa0e85d155564e2e272a28d1802ca10daf4496794697cf8db5856cb6c1");
  });
});

describe("parseChallenge", () => {
  it("tolerates odd spacing, case and quoted commas", () => {
    const c = parseChallenge(
      '  dIgEsT   REALM = "a, b\\"c" ,nonce=abc,  Algorithm=sha-256 , QOP="auth , auth-int",stale=TRUE'
    );
    expect(c).toEqual({
      realm: 'a, b"c',
      nonce: "abc",
      algorithm: "SHA-256",
      qop: ["auth", "auth-int"],
      stale: true
    });
  });

  it("handles a challenge with no qop and defaults to MD5", () => {
    const c = parseChallenge('Digest realm="r", nonce="n"')!;
    expect(c.algorithm).toBe("MD5");
    expect(c.qop).toEqual([]);
    const header = authorize({ challenge: c, method: "INVITE", uri: "sip:a@b", username: "u", password: "p", nc: 1 });
    expect(header).not.toMatch(/qop|nc=|cnonce/);
    expect(header).toContain("algorithm=MD5");
  });

  it("rejects what it cannot answer", () => {
    for (const bad of [
      "",
      "Basic realm=x",
      'Digest nonce="n"',
      'Digest realm="r"',
      'Digest realm="r", nonce="n", algorithm=SHA-512-256',
      'Digest realm="unterminated, nonce="n',
      "Digest realm",
      `Digest realm="r", nonce="${"x".repeat(5000)}"`
    ]) {
      expect(parseChallenge(bad)).toBeUndefined();
    }
  });

  it("never throws on random or mutated input", () => {
    const seed = 'Digest realm="r", nonce="n", qop="auth", algorithm=MD5, opaque="o"';
    let state = 12345;
    const rand = (max: number) => {
      state = (state * 1103515245 + 12345) & 0x7fffffff;
      return state % max;
    };
    const alphabet = ' ,="\\\u0000éDd=,"';
    for (let i = 0; i < 2000; i += 1) {
      const chars = seed.split("");
      for (let k = 0; k < 1 + rand(6); k += 1) {
        const at = rand(chars.length);
        const op = rand(3);
        if (op === 0) chars.splice(at, 1);
        else if (op === 1) chars.splice(at, 0, alphabet[rand(alphabet.length)]!);
        else chars[at] = alphabet[rand(alphabet.length)]!;
      }
      const text = chars.join("");
      expect(() => parseChallenge(text)).not.toThrow();
      expect(() => parseCredentials(text)).not.toThrow();
    }
  });
});

describe("strongestChallenge", () => {
  it("prefers SHA-256 over MD5 in either order", () => {
    const md5 = 'Digest realm="r", nonce="a", algorithm=MD5, qop="auth"';
    const sha = 'Digest realm="r", nonce="b", algorithm=SHA-256, qop="auth"';
    expect(strongestChallenge([md5, sha])?.nonce).toBe("b");
    expect(strongestChallenge([sha, md5])?.nonce).toBe("b");
  });

  it("falls back to MD5, skips auth-int only and junk", () => {
    expect(strongestChallenge(["junk", 'Digest realm="r", nonce="a"'])?.algorithm).toBe("MD5");
    expect(strongestChallenge(['Digest realm="r", nonce="a", qop="auth-int"'])).toBeUndefined();
    expect(strongestChallenge([])).toBeUndefined();
  });
});

describe("parseCredentials", () => {
  it("needs the five required fields", () => {
    expect(parseCredentials('Digest username="u", realm="r", nonce="n", uri="x"')).toBeUndefined();
    expect(parseCredentials('Basic username="u"')).toBeUndefined();
    expect(
      parseCredentials('Digest username="u", realm="r", nonce="n", uri="x", response="z", algorithm=nope')
    ).toBeUndefined();
    const c = parseCredentials(
      'Digest username="u", realm="r", nonce="n", uri="x", response="z", qop=auth, nc=00000001, cnonce="c", opaque="o"'
    );
    expect(c).toEqual({
      username: "u",
      realm: "r",
      nonce: "n",
      uri: "x",
      response: "z",
      algorithm: "MD5",
      qop: "auth",
      nc: "00000001",
      cnonce: "c",
      opaque: "o"
    });
  });
});

describe("createVerifier", () => {
  const secret = Buffer.from("0123456789abcdef0123456789abcdef");
  const uri = "sip:relay@example.com";

  function setup(realm = "relay") {
    const clock = { t: 1_800_000_000_000 };
    const verifier = createVerifier({ realm, secret, now: () => clock.t });
    return { clock, verifier };
  }

  function answer(values: string[], password = "pw", pick: "SHA-256" | "MD5" = "SHA-256") {
    const challenge = values.map(parseChallenge).find((c) => c?.algorithm === pick)!;
    const header = authorize({ challenge, method: "INVITE", uri, username: "pbx", password, nc: 1, cnonce: "abcd" });
    return parseCredentials(header)!;
  }

  it("round trips for both algorithms", () => {
    const { verifier } = setup();
    const values = verifier.challenge();
    expect(values).toHaveLength(2);
    expect(values[0]).toContain("SHA-256");
    expect(values[1]).toContain("algorithm=MD5");
    for (const pick of ["SHA-256", "MD5"] as const) {
      expect(verifier.verify(answer(values, "pw", pick), "INVITE", "pbx", "pw")).toBe("ok");
    }
  });

  it("returns stale after the ttl, and marks a re-challenge stale", () => {
    const { clock, verifier } = setup();
    const credentials = answer(verifier.challenge());
    clock.t += 5 * 60_000 + 1;
    expect(verifier.verify(credentials, "INVITE", "pbx", "pw")).toBe("stale");
    expect(verifier.verify(answer(verifier.challenge(), "wrong"), "INVITE", "pbx", "pw")).toBe("bad");
    expect(verifier.challenge(true)[0]).toContain("stale=true");
  });

  it("rejects a wrong password, method, username, realm, foreign nonce and missing qop", () => {
    const { verifier } = setup();
    const values = verifier.challenge();
    const good = answer(values);
    expect(verifier.verify(answer(values, "nope"), "INVITE", "pbx", "pw")).toBe("bad");
    expect(verifier.verify(good, "BYE", "pbx", "pw")).toBe("bad");
    expect(verifier.verify(good, "INVITE", "other", "pw")).toBe("bad");
    expect(verifier.verify({ ...good, realm: "elsewhere" }, "INVITE", "pbx", "pw")).toBe("bad");
    expect(verifier.verify({ ...good, qop: undefined }, "INVITE", "pbx", "pw")).toBe("bad");

    const other = createVerifier({ realm: "relay", secret: Buffer.from("a different secret entirely!!!!!") });
    expect(other.verify(good, "INVITE", "pbx", "pw")).toBe("bad");

    const forged = authorize({
      challenge: { realm: "relay", nonce: "not-ours", algorithm: "SHA-256", qop: ["auth"], stale: false },
      method: "INVITE",
      uri,
      username: "pbx",
      password: "pw",
      nc: 1
    });
    expect(verifier.verify(parseCredentials(forged)!, "INVITE", "pbx", "pw")).toBe("bad");
  });
});
