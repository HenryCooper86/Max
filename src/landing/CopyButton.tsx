import { Check, Copy } from "@phosphor-icons/react";
import { useState } from "react";
import { useLanguage } from "../components/LanguageToggle";
import { localized } from "../lib/i18n";

/** Copies text and says so for a moment. */
export function CopyButton({ text, label }: { text: string; label: string }) {
  const { language } = useLanguage();
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      className="siteButton quiet small"
      onClick={() => {
        void navigator.clipboard?.writeText(text).then(
          () => {
            setCopied(true);
            window.setTimeout(() => setCopied(false), 1600);
          },
          () => setCopied(false)
        );
      }}
    >
      {copied ? <Check size={16} aria-hidden="true" /> : <Copy size={16} aria-hidden="true" />}
      {copied ? localized(language, "已复制", "Copied") : label}
    </button>
  );
}
