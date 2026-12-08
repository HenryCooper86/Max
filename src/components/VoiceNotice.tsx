import type { VoiceNotice as Notice } from "../hooks/useHelmetAgent";
import { useLanguage } from "./LanguageToggle";

/** What the rider needs to be told about the session: why it would not start, or why it ended. */
export function VoiceNotice({ notice }: { notice: Notice | null }) {
  const { t } = useLanguage();
  if (!notice) return null;
  return (
    <p className="voiceReadoutHint" role={notice.kind === "error" ? "alert" : "status"}>
      {"key" in notice ? t(notice.key) : notice.text}
    </p>
  );
}
