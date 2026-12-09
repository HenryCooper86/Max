import { afterEach, describe, expect, it } from "vitest";
import { buildHealth } from "../server/config";
import { config, contactEmailFrom } from "../server/runtime-config";

describe("CONTACT_EMAIL on the relay", () => {
  const saved = config.contactEmail;
  afterEach(() => {
    config.contactEmail = saved;
  });

  it("takes a plain address and refuses anything that would change a mailto link or a page", () => {
    expect(contactEmailFrom(" help@acme.example ")).toBe("help@acme.example");
    expect(contactEmailFrom("a.b+c@x.co")).toBe("a.b+c@x.co");
    for (const bad of [
      undefined,
      "",
      "help",
      "a@b",
      "a b@c.d",
      "a@b.c?cc=x@y.z",
      "a@b.c#x",
      "<a@b.c>",
      "a@b.c,d@e.f"
    ]) {
      expect(contactEmailFrom(bad), String(bad)).toBeUndefined();
    }
    expect(contactEmailFrom(`${"a".repeat(250)}@b.co`)).toBeUndefined();
  });

  it("is reported in /health only when it is set", () => {
    config.contactEmail = undefined;
    expect(buildHealth(1)).not.toHaveProperty("contact");
    config.contactEmail = "help@acme.example";
    expect(buildHealth(1).contact).toBe("help@acme.example");
  });
});
