import { ArchitectureDiagram } from "../architecture/Diagram";
import { DIAGRAMS } from "../architecture/diagrams";
import { useLanguage } from "../components/LanguageToggle";
import { localized } from "../lib/i18n";
import { ARCHITECTURE_PATH, REPOSITORY_URL } from "../lib/routes";

/** The full write-up: how each app checks an update, and how to publish one. */
const UPDATES_DOC_URL = `${REPOSITORY_URL}/blob/main/docs/updates.md`;

/** How the apps and the helmet board update themselves from the relay, with the animated diagram. */
export function UpdatesSection() {
  const { language } = useLanguage();
  const say = (zh: string, en: string) => localized(language, zh, en);
  const diagram = DIAGRAMS.find((entry) => entry.id === "updates");
  const apps = [
    {
      title: "Android",
      text: say(
        "从你的中继下载新版本，核对大小、SHA-256，并确认签名密钥与已安装的应用相同。骑手点“安装”后才装，免提对话中不会安装。",
        "Downloads the new version from your relay and checks its size, its SHA-256 and that it is signed with the installed app’s own key. It installs when the rider taps Install, never during a hands-free conversation."
      )
    },
    {
      title: say("头盔主板", "Helmet board"),
      text: say(
        "只接受带 Ed25519 签名的版本。先在后台构建，头盔空闲 10 分钟后才切换；新版本起不来就自动退回上一个。",
        "Accepts only a release with an Ed25519 signature. It builds in the background, switches after 10 idle minutes, and goes back to the previous release if the new one does not start."
      )
    },
    {
      title: "iPhone",
      text: say(
        "苹果不允许应用替换自己的代码，所以更新通过 TestFlight 发布。中继有新版本时，应用在设置里提示，并可一键打开 TestFlight。",
        "Apple does not let an app replace its own code, so updates come through TestFlight. When the relay has a newer build, the app says so in its settings, with a button that opens TestFlight."
      )
    }
  ];
  return (
    <section className="siteSection" aria-labelledby="updates">
      <header className="sectionHead" data-reveal="">
        <h2 id="updates">{say("在线更新", "Updates over the air")}</h2>
        <p>
          {say(
            "骑手不用每次都重新安装。你的中继保存每个应用的最新版本，应用自己来问，安装前先核对，版本号只升不降。",
            "Riders don’t reinstall Max for every change. Your relay holds the newest build of each app; the apps ask for it, check it before installing, and never go back a version."
          )}
        </p>
      </header>
      {diagram ? (
        <figure className="archFigure" data-reveal="">
          <ArchitectureDiagram diagram={diagram} language={language === "en-US" ? "en" : "zh"} />
        </figure>
      ) : null}
      <ul className="phoneFeatures revealStagger" data-reveal="">
        {apps.map((app) => (
          <li key={app.title}>
            <h3>{app.title}</h3>
            <p>{app.text}</p>
          </li>
        ))}
      </ul>
      <p className="archMore updatesLinks" data-reveal="">
        <a className="siteButton secondary" href={UPDATES_DOC_URL} rel="noreferrer noopener">
          {say("更新是怎么工作的", "How updates work")}
        </a>
        <a className="siteButton quiet" href={`${ARCHITECTURE_PATH}#arch-updates`}>
          {say("在架构页查看", "See it in the architecture")}
        </a>
      </p>
    </section>
  );
}
