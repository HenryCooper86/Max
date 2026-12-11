// The signed-in person's profile, in the top-right corner of the voice screen: who is signed in, their account
// controls and, for an administrator only, the way into Administration, which has no button of its own on the
// voice screen.

import { CaretDown, ShieldCheck, UserCircle } from "@phosphor-icons/react";
import { useEffect, useRef, type Ref } from "react";
import { AccountSessionControls } from "./AccountBar";
import { useLanguage } from "./LanguageToggle";
import { adminRoleLabel } from "./admin/admin-model";
import { localized } from "../lib/i18n";
import type { AuthUser } from "../lib/auth";

type Props = {
  user: AuthUser;
  onSignedOut: () => void;
  /** Opens Administration; offered only to an administrator. */
  onOpenAdmin: () => void;
  /** The button that opens the menu, so focus can come back to it after Administration closes. */
  summaryRef?: Ref<HTMLElement>;
};

export function ProfileMenu({ user, onSignedOut, onOpenAdmin, summaryRef }: Props) {
  const { language } = useLanguage();
  const menuRef = useRef<HTMLDetailsElement>(null);
  const name = user.displayName || user.username;

  useEffect(() => {
    const close = (focusSummary: boolean) => {
      const menu = menuRef.current;
      if (!menu?.open) return;
      menu.open = false;
      if (focusSummary) menu.querySelector("summary")?.focus();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") close(true);
    };
    const onPointerDown = (event: PointerEvent) => {
      if (event.target instanceof Node && !menuRef.current?.contains(event.target)) close(false);
    };
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("pointerdown", onPointerDown);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("pointerdown", onPointerDown);
    };
  }, []);

  return (
    <details className="profileMenu" ref={menuRef}>
      <summary
        ref={summaryRef as Ref<HTMLElement>}
        aria-label={localized(language, `账号：${name}`, `Account: ${name}`)}
      >
        <UserCircle size={24} aria-hidden="true" />
        <span>{name}</span>
        <CaretDown aria-hidden="true" />
      </summary>
      <div className="profileMenuPanel">
        <p>
          <ShieldCheck aria-hidden="true" /> {adminRoleLabel(user.role, language)}
        </p>
        {user.role === "admin" ? (
          <button
            type="button"
            className="profileMenuAdmin"
            onClick={() => {
              if (menuRef.current) menuRef.current.open = false;
              onOpenAdmin();
            }}
          >
            <ShieldCheck size={18} aria-hidden="true" />
            {localized(language, "打开管理面板", "Open administration")}
          </button>
        ) : null}
        <AccountSessionControls
          user={user}
          onSignedOut={onSignedOut}
          showConnectionToken={user.role === "admin" || user.role === "reviewer"}
        />
      </div>
    </details>
  );
}
