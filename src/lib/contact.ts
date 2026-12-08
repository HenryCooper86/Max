import { useEffect, useState } from "react";
import { fetchAgentHealth } from "./utils";

// Where this relay's users write for an account, an invitation or help. The relay's operator sets it with
// CONTACT_EMAIL and the relay reports it in /health; with none, the pages show no address at all.

let pending: Promise<string | undefined> | undefined;

/** The relay's contact address, asked for once per page load. */
function loadContactEmail(): Promise<string | undefined> {
  pending ??= fetchAgentHealth().then(
    (health) => (typeof health?.contact === "string" && health.contact ? health.contact : undefined),
    () => undefined
  );
  return pending;
}

/** Forgets the address asked for, so a test can serve another. */
export function resetContactEmail(): void {
  pending = undefined;
}

/** The relay's contact address once /health has answered; undefined before then and when it has none. */
export function useContactEmail(): string | undefined {
  const [email, setEmail] = useState<string | undefined>(undefined);
  useEffect(() => {
    let live = true;
    void loadContactEmail().then((value) => {
      if (live) setEmail(value);
    });
    return () => {
      live = false;
    };
  }, []);
  return email;
}

/** A mailto link to the address, with a subject that says what it is about. */
export function contactUrl(email: string, subject: string): string {
  return `mailto:${email}?subject=${encodeURIComponent(subject)}`;
}
