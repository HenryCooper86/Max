/** One browser-owned queue shared by voice, buttons and track completion. */
export type MusicControl = "play" | "pause" | "next" | "previous";
export type MusicTrack = { title: string; url: string };
export type MusicState = {
  provider: "qq" | "local";
  visible: boolean;
  tracks: MusicTrack[];
  index: number;
  playing: boolean;
  busy: boolean;
  message: string | null;
};
export type MusicResult = { status: "ok" | "failed" | "unsupported"; reason?: string };
export const EMPTY_MUSIC: MusicState = {
  provider: "qq",
  visible: false,
  tracks: [],
  index: -1,
  playing: false,
  busy: false,
  message: null
};
type AudioDriver = Pick<
  HTMLAudioElement,
  "src" | "paused" | "play" | "pause" | "load" | "addEventListener" | "removeAttribute"
>;

export function createMusicController(deps: {
  createAudio: () => AudioDriver;
  onState: (state: MusicState) => void;
  revokeUrl: (url: string) => void;
  /** The language the messages are worded in, read when one is shown. Chinese when left out. */
  language?: () => "zh" | "en";
}) {
  const say = (zh: string, en: string) => (deps.language?.() === "en" ? en : zh);
  let state: MusicState = { ...EMPTY_MUSIC };
  let audio: AudioDriver | null = null;
  let generation = 0;
  let cancelPlay: (() => void) | undefined;
  const publish = (patch: Partial<MusicState>) => {
    state = { ...state, ...patch };
    deps.onState(state);
  };
  const fail = (reason: string, message: string): MusicResult => {
    publish({ message });
    return { status: "failed", reason };
  };
  function driver() {
    if (!audio) {
      audio = deps.createAudio();
      audio.addEventListener("play", () => publish({ playing: true }));
      audio.addEventListener("pause", () => publish({ playing: false }));
      audio.addEventListener("ended", () => {
        publish({ playing: false });
        if (state.index + 1 < state.tracks.length) void perform("next");
      });
      audio.addEventListener("error", () => {
        cancelPlay?.();
        publish({
          playing: false,
          busy: false,
          message: say(
            "无法播放此文件，请选择浏览器支持的音频。",
            "This file cannot be played. Choose audio your browser supports."
          )
        });
      });
    }
    return audio;
  }
  function stop() {
    generation += 1;
    cancelPlay?.();
    audio?.pause();
    publish({ playing: false, busy: false });
  }
  async function perform(control: MusicControl, app?: string): Promise<MusicResult> {
    if (app && !/^qq\s*(音乐|music)$/i.test(app.trim())) return { status: "unsupported", reason: "player.unsupported" };
    if (app) selectQQ();
    if (state.provider === "qq") {
      publish({
        visible: true,
        message: say(
          "请在 QQ 音乐中播放或切歌。网页版 Max 暂未接入 QQ 音乐播放授权，无法控制它的播放。",
          "Play and skip in QQ Music. Max on the web is not authorised to control QQ Music playback yet."
        )
      });
      return { status: "unsupported", reason: "music.qq.integrationRequired" };
    }
    if (control === "pause") {
      stop();
      return { status: "ok" };
    }
    publish({ visible: true });
    if (state.busy) return { status: "failed", reason: "music.busy" };
    if (!state.tracks.length)
      return fail(
        "music.emptyQueue",
        say(
          "请先选择多首音乐文件，歌曲只在此浏览器播放。",
          "Choose some music files first. Songs play only in this browser."
        )
      );
    const index = state.index + (control === "next" ? 1 : control === "previous" ? -1 : 0);
    if (index < 0 || index >= state.tracks.length)
      return fail(
        "music.queueEnd",
        say("已到播放队列边界，请选择更多音乐。", "You have reached the end of the queue. Choose more music.")
      );
    const owner = ++generation;
    const player = driver();
    const track = state.tracks[index]!;
    if (player.src !== track.url) player.src = track.url;
    publish({ index, busy: true, message: null });
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        player.play(),
        new Promise<never>((_, reject) => {
          cancelPlay = () => reject(new Error("cancelled"));
          timer = setTimeout(() => reject(new Error("timeout")), 6000);
        })
      ]);
      if (owner !== generation) return { status: "failed", reason: "action.cancelled" };
      if (player.paused) throw new Error("paused");
      publish({ playing: true });
      return { status: "ok" };
    } catch {
      if (owner !== generation) return { status: "failed", reason: "action.cancelled" };
      player.pause();
      return fail(
        "music.unavailable",
        say(
          "播放未开始，请点播放按钮授权音频，或重新选择可用的音乐文件。",
          "Playback did not start. Press play to allow audio, or choose music files that work."
        )
      );
    } finally {
      clearTimeout(timer);
      if (owner === generation) {
        cancelPlay = undefined;
        publish({ busy: false });
      }
    }
  }
  function clear() {
    stop();
    if (audio) {
      audio.removeAttribute("src");
      audio.load();
    }
    state.tracks.forEach((track) => deps.revokeUrl(track.url));
    publish({ ...EMPTY_MUSIC });
  }
  function select(tracks: MusicTrack[]) {
    clear();
    if (!tracks.length) return;
    publish({ provider: "local", tracks, index: 0, visible: true });
    void perform("play");
  }
  function selectQQ() {
    clear();
    publish({ visible: true });
  }
  return { perform, select, stop, clear, selectQQ };
}
