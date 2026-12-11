import { X } from "@phosphor-icons/react";
import { useEffect, useId, useRef, type ReactNode } from "react";
import { LanguageToggle, useLanguage } from "./LanguageToggle";

/** A sheet over the voice screen, as Settings and Testing are: a modal dialog with its title, the language toggle and
 *  Done, that keeps focus inside it, closes on Escape or a click outside, and gives focus back when it closes. */
export function SettingsSheetFrame({
  titleId,
  title,
  onClose,
  children
}: {
  titleId: string;
  title: string;
  onClose: () => void;
  children: ReactNode;
}) {
  const { t } = useLanguage();
  const dialogRef = useRef<HTMLElement>(null);
  const closeButtonRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    const previousOverflow = document.body.style.overflow;
    const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    document.body.style.overflow = "hidden";
    closeButtonRef.current?.focus();
    const handleDialogKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        onClose();
        return;
      }
      if (event.key !== "Tab") return;
      const focusable = dialogRef.current?.querySelectorAll<HTMLElement>(
        'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), summary, a[href], [tabindex]:not([tabindex="-1"])'
      );
      if (!focusable?.length) return;
      const first = focusable.item(0);
      const last = focusable.item(focusable.length - 1);
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    };
    window.addEventListener("keydown", handleDialogKey);
    return () => {
      document.body.style.overflow = previousOverflow;
      window.removeEventListener("keydown", handleDialogKey);
      previousFocus?.focus();
    };
  }, [onClose]);

  return (
    <div
      className="settingsBackdrop"
      role="presentation"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <section className="settingsSheet" ref={dialogRef} role="dialog" aria-modal="true" aria-labelledby={titleId}>
        <header className="settingsHeader">
          <h1 id={titleId}>{title}</h1>
          <div className="settingsHeaderActions">
            <LanguageToggle />
            <button
              ref={closeButtonRef}
              type="button"
              className="settingsDone"
              onClick={onClose}
              aria-label={t("settings.doneAria")}
            >
              <X className="settingsDoneIcon" size={20} weight="bold" aria-hidden="true" />
              <span className="settingsDoneLabel">{t("settings.done")}</span>
            </button>
          </div>
        </header>
        {children}
      </section>
    </div>
  );
}

/** A labelled group of rows. The label sits outside the group so hierarchy
 *  comes from spacing and one surface step, not nested boxes. */
export function Section({ title, help, children }: { title: string; help?: string; children: ReactNode }) {
  const id = useId();
  return (
    <section className="settingsSection" aria-labelledby={id}>
      <h2 className="settingsSectionLabel" id={id}>
        {title}
      </h2>
      <div className="settingsList">{children}</div>
      {help ? <p className="settingsSectionHelp">{help}</p> : null}
    </section>
  );
}

/** One row: label (and optional detail) on the left, control or value right.
 *  `stack` puts a wide control under the label instead. */
export function Row({
  label,
  detail,
  stack = false,
  className = "",
  children
}: {
  label: ReactNode;
  detail?: ReactNode;
  stack?: boolean;
  className?: string;
  children?: ReactNode;
}) {
  return (
    <div className={`settingsRow${stack ? " stack" : ""}${className ? ` ${className}` : ""}`}>
      <div className="settingsRowText">
        <span className="settingsRowLabel">{label}</span>
        {detail ? <span className="settingsRowDetail">{detail}</span> : null}
      </div>
      {children !== undefined ? <div className="settingsRowControl">{children}</div> : null}
    </div>
  );
}
