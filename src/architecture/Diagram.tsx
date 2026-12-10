/**
 * Draws one architecture diagram as an animated SVG.
 *
 * The same component serves the website (inline, in the visitor's language and
 * the site's colours) and the documentation (scripts/render-architecture.ts
 * writes it to docs/architecture/*.svg in English, which GitHub shows in the
 * README). So everything moves with CSS inside the SVG itself: no script, no
 * external font or image, and colours that fall back to Max's own when the
 * page around it has none.
 *
 * Motion is decoration. Each connection shows small packets travelling along
 * it, and a diagram with steps lights them one after another. With reduced
 * motion the packets are drawn still and every step is shown at once.
 */

export type Text = readonly [zh: string, en: string];
export type Tone = "accent" | "user" | "ok" | "warn" | "danger" | "plain" | "muted";
/** How the packets on a connection move: steadily, or held back and then rushed (a TCP stream after a loss). */
type Motion = "steady" | "stall";

export type DiagramNode = {
  x: number;
  y: number;
  w: number;
  h: number;
  title: Text;
  lines?: readonly Text[];
  tone?: Tone;
  /** Lit during this step of the diagram's cycle (0-based), dimmed the rest of the time. */
  step?: number;
  /** A small cell: its title in the size of the lines. */
  small?: boolean;
};

type DiagramGroup = { x: number; y: number; w: number; h: number; title: Text; tone?: Tone };

export type DiagramFlow = {
  /** An SVG path, drawn in the direction the packets travel. */
  d: string;
  tone: Tone;
  step?: number;
  motion?: Motion;
  /** Seconds for one packet spacing to pass; smaller is faster. */
  speed?: number;
  /** A connection that exists but carries nothing in this picture. */
  quiet?: boolean;
  dashed?: boolean;
  arrow?: boolean;
};

type DiagramNote = {
  x: number;
  y: number;
  text: Text;
  tone?: Tone;
  anchor?: "start" | "middle" | "end";
  size?: number;
  step?: number;
  mono?: boolean;
};

export type Diagram = {
  id: string;
  width: number;
  height: number;
  title: Text;
  summary: Text;
  groups?: readonly DiagramGroup[];
  nodes: readonly DiagramNode[];
  flows?: readonly DiagramFlow[];
  notes?: readonly DiagramNote[];
  legend?: readonly { tone: Tone; text: Text }[];
  /** How many steps light in turn, and how long each stays lit. */
  steps?: { count: number; seconds: number };
};

export const NODE_PADDING = 16;
const TITLE_SIZE = 14;
export const LINE_SIZE = 12;
const LINE_GAP = 17;
/** Room above the drawing for the title and summary, in the standalone files. */
const FRAME_HEADER = 76;
/** Room below the drawing for the legend. */
const LEGEND_ROW = 34;

const TONES: Record<Tone, string> = {
  accent: "var(--accent, #c6f432)",
  user: "var(--user, #ff7a45)",
  ok: "var(--ok, #3ddc97)",
  warn: "var(--warn, #ffc53d)",
  danger: "var(--danger, #ff5a4d)",
  plain: "var(--text-2, #a3abb3)",
  muted: "var(--text-3, #6b737c)"
};

const FONT =
  'var(--font-display, "Space Grotesk"), ui-sans-serif, -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Noto Sans SC", "Microsoft YaHei", sans-serif';
const MONO = 'var(--font-mono, "Space Mono"), ui-monospace, SFMono-Regular, Menlo, monospace';

/** The stylesheet inside one diagram. Scoped by the diagram's class, so several can share a page. */
function styles(diagram: Diagram): string {
  const scope = `.ad-${diagram.id}`;
  const tones = (Object.keys(TONES) as Tone[])
    .map((tone) => `${scope} .s-${tone}{stroke:${TONES[tone]}} ${scope} .f-${tone}{fill:${TONES[tone]}}`)
    .join(" ");
  const steps = diagram.steps;
  let stepCss = "";
  if (steps) {
    // One slot of the cycle per step: fade in, stay lit for the slot, fade out.
    const slot = 100 / steps.count;
    const lit = Math.min(slot * 0.12, 3).toFixed(2);
    const off = Math.min(slot + Math.min(slot * 0.12, 3), 99.9).toFixed(2);
    stepCss =
      `@keyframes ad-${diagram.id}-step{0%{opacity:.22}${lit}%{opacity:1}${slot.toFixed(2)}%{opacity:1}${off}%{opacity:.22}100%{opacity:.22}}` +
      `${scope} .step{opacity:.22;animation:ad-${diagram.id}-step ${steps.count * steps.seconds}s linear infinite both}`;
  }
  return (
    `${scope}{font-family:${FONT}}` +
    `${scope} .bg{fill:var(--surface-1, #131518);stroke:var(--line-strong, rgba(255,255,255,.14))}` +
    `${scope} .group{fill:rgba(255,255,255,.015);stroke:var(--line-strong, rgba(255,255,255,.14));stroke-dasharray:4 5}` +
    `${scope} .gt{font-family:${MONO};font-size:11px;letter-spacing:.08em;fill:var(--text-3, #6b737c)}` +
    `${scope} .box{fill:var(--surface-2, #1a1d21);stroke:var(--line-strong, rgba(255,255,255,.14))}` +
    `${scope} .nt{font-size:${TITLE_SIZE}px;font-weight:600;fill:var(--text, #f2f4f5)}` +
    `${scope} .nt.small{font-size:${LINE_SIZE + 1}px}` +
    `${scope} .nl{font-size:${LINE_SIZE}px;fill:var(--text-2, #a3abb3)}` +
    `${scope} .mono{font-family:${MONO}}` +
    `${scope} .ht{font-size:20px;font-weight:700;fill:var(--text, #f2f4f5)}` +
    `${scope} .hs{font-size:13px;fill:var(--text-2, #a3abb3)}` +
    `${scope} .lt{font-size:12px;fill:var(--text-2, #a3abb3)}` +
    `${scope} .track{fill:none;stroke:var(--line-strong, rgba(255,255,255,.14));stroke-width:1.5}` +
    `${scope} .track.dashed{stroke-dasharray:5 5}` +
    `${scope} .pulse{fill:none;stroke-width:3;stroke-linecap:round;stroke-dasharray:3 22;animation:ad-move 1.6s linear infinite}` +
    `${scope} .pulse.stall{animation-name:ad-stall;animation-timing-function:ease-in}` +
    `${scope} .legend-line{stroke-width:3;stroke-linecap:round}` +
    tones +
    stepCss +
    "@keyframes ad-move{from{stroke-dashoffset:25}to{stroke-dashoffset:0}}" +
    "@keyframes ad-stall{0%{stroke-dashoffset:50}30%{stroke-dashoffset:42}72%{stroke-dashoffset:42}100%{stroke-dashoffset:0}}" +
    `@media (prefers-reduced-motion: reduce){${scope} .pulse{animation:none}${scope} .step{animation:none;opacity:1}}`
  );
}

function stepProps(
  step: number | undefined,
  diagram: Diagram
): { className: string; style?: { animationDelay: string } } {
  if (step === undefined || !diagram.steps) return { className: "" };
  return { className: "step", style: { animationDelay: `${step * diagram.steps.seconds}s` } };
}

export function titleSize(node: DiagramNode): number {
  return node.small ? LINE_SIZE + 1 : TITLE_SIZE;
}

/** Where a node's text sits: a title alone is centred; a title with lines starts at the top. */
export function nodeTextLayout(node: DiagramNode): { titleY: number; lineYs: number[] } {
  const lines = node.lines ?? [];
  const size = titleSize(node);
  if (lines.length === 0) return { titleY: node.y + node.h / 2 + size * 0.35, lineYs: [] };
  const block = size + lines.length * LINE_GAP;
  const top = node.y + (node.h - block) / 2 + size * 0.85;
  return { titleY: top, lineYs: lines.map((_, index) => top + (index + 1) * LINE_GAP) };
}

export function ArchitectureDiagram({
  diagram,
  language,
  framed = false
}: {
  diagram: Diagram;
  /** "zh" or "en": which half of every label is drawn. */
  language: "zh" | "en";
  /** Draw the title and summary into the picture, for a standalone file. */
  framed?: boolean;
}) {
  const say = (text: Text) => (language === "zh" ? text[0] : text[1]);
  const top = framed ? FRAME_HEADER : 0;
  const legendHeight = diagram.legend?.length ? LEGEND_ROW : 0;
  const width = diagram.width;
  const height = diagram.height + top + legendHeight;
  const id = `ad-${diagram.id}`;
  const markerTones = Array.from(
    new Set((diagram.flows ?? []).filter((flow) => flow.arrow !== false).map((f) => f.tone))
  );
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      className={id}
      viewBox={`0 0 ${width} ${height}`}
      width={framed ? width : "100%"}
      height={framed ? height : undefined}
      role="img"
      aria-labelledby={`${id}-title ${id}-desc`}
    >
      <title id={`${id}-title`}>{say(diagram.title)}</title>
      <desc id={`${id}-desc`}>{say(diagram.summary)}</desc>
      <style>{styles(diagram)}</style>
      <defs>
        {markerTones.map((tone) => (
          <marker
            key={tone}
            id={`${id}-arrow-${tone}`}
            viewBox="0 0 10 10"
            refX="8"
            refY="5"
            markerWidth="7"
            markerHeight="7"
            orient="auto-start-reverse"
          >
            <path d="M0 0 L10 5 L0 10 z" className={`f-${tone}`} />
          </marker>
        ))}
      </defs>
      <rect className="bg" x="0.5" y="0.5" width={width - 1} height={height - 1} rx="20" />
      {framed ? (
        <g>
          <text className="ht" x="28" y="40">
            {say(diagram.title)}
          </text>
          <text className="hs" x="28" y="62">
            {say(diagram.summary)}
          </text>
        </g>
      ) : null}
      <g transform={`translate(0 ${top})`}>
        {(diagram.groups ?? []).map((group, index) => (
          <g key={`g${index}`}>
            <rect className="group" x={group.x} y={group.y} width={group.w} height={group.h} rx="16" />
            <text className={`gt${group.tone ? ` f-${group.tone}` : ""}`} x={group.x + 14} y={group.y + 20}>
              {say(group.title).toUpperCase()}
            </text>
          </g>
        ))}
        {(diagram.flows ?? []).map((flow, index) => {
          const step = stepProps(flow.step, diagram);
          return (
            <g key={`f${index}`} className={step.className} style={step.style}>
              <path
                className={`track${flow.dashed ? " dashed" : ""}`}
                d={flow.d}
                markerEnd={flow.arrow === false ? undefined : `url(#${id}-arrow-${flow.tone})`}
              />
              {flow.quiet ? null : (
                <path
                  className={`pulse s-${flow.tone}${flow.motion === "stall" ? " stall" : ""}`}
                  d={flow.d}
                  pathLength={100}
                  style={{ animationDuration: `${flow.speed ?? (flow.motion === "stall" ? 3.6 : 1.6)}s` }}
                />
              )}
            </g>
          );
        })}
        {diagram.nodes.map((node, index) => {
          const step = stepProps(node.step, diagram);
          const layout = nodeTextLayout(node);
          return (
            <g key={`n${index}`} className={step.className} style={step.style}>
              <rect className="box" x={node.x} y={node.y} width={node.w} height={node.h} rx="12" />
              <rect
                className={`f-${node.tone ?? "muted"}`}
                x={node.x}
                y={node.y + 10}
                width="3"
                height={node.h - 20}
                rx="1.5"
              />
              <text className={`nt${node.small ? " small" : ""}`} x={node.x + NODE_PADDING} y={layout.titleY}>
                {say(node.title)}
              </text>
              {(node.lines ?? []).map((line, lineIndex) => (
                <text key={lineIndex} className="nl" x={node.x + NODE_PADDING} y={layout.lineYs[lineIndex]}>
                  {say(line)}
                </text>
              ))}
            </g>
          );
        })}
        {(diagram.notes ?? []).map((note, index) => {
          const step = stepProps(note.step, diagram);
          return (
            <text
              key={`t${index}`}
              className={`lt f-${note.tone ?? "plain"}${note.mono ? " mono" : ""}${step.className ? ` ${step.className}` : ""}`}
              style={{ ...step.style, fontSize: note.size ? `${note.size}px` : undefined }}
              x={note.x}
              y={note.y}
              textAnchor={note.anchor ?? "start"}
            >
              {say(note.text)}
            </text>
          );
        })}
      </g>
      {diagram.legend?.length ? (
        <g transform={`translate(28 ${height - 20})`}>
          {diagram.legend.map((item, index) => (
            <g key={index} transform={`translate(${index * 230} 0)`}>
              <line className={`legend-line s-${item.tone}`} x1="0" y1="-4" x2="22" y2="-4" />
              <text className="lt" x="32" y="0">
                {say(item.text)}
              </text>
            </g>
          ))}
        </g>
      ) : null}
    </svg>
  );
}
