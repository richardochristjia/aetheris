import type { CSSProperties } from "react";

export type AgentId = "he" | "ne" | "ar" | "kr" | "rn" | "xe";
export type AvatarStatus = "working" | "waiting" | "idle" | "static";

export const AGENTS: Record<
  AgentId,
  { sym: string; name: string; main: string; light: string; deep: string; eye: string }
> = {
  he: {
    sym: "He",
    name: "Helium",
    main: "#FFA07A",
    light: "#FFD3BF",
    deep: "#E0744B",
    eye: "#5A1E0C",
  },
  ne: {
    sym: "Ne",
    name: "Neon",
    main: "#FF5A36",
    light: "#FFB3A1",
    deep: "#C93A1B",
    eye: "#FFD9CF",
  },
  ar: {
    sym: "Ar",
    name: "Argon",
    main: "#A78BFA",
    light: "#DCD0FF",
    deep: "#7C5CE6",
    eye: "#24135E",
  },
  kr: {
    sym: "Kr",
    name: "Krypton",
    main: "#5EEAD4",
    light: "#BFF8EE",
    deep: "#20B39E",
    eye: "#073F38",
  },
  xe: {
    sym: "Xe",
    name: "Xenon",
    main: "#60A5FA",
    light: "#BFDBFE",
    deep: "#2F78E0",
    eye: "#BFDBFE",
  },
  rn: {
    sym: "Rn",
    name: "Radon",
    main: "#F472B6",
    light: "#FBC6E1",
    deep: "#CC3E86",
    eye: "#5A0B33",
  },
};
export const SLOT_AGENTS: AgentId[] = ["he", "ne", "ar", "kr", "rn"];

// Geometry is the 96x96 layer list of Avatar.dc.html, kept as its inline style strings.
const css = (s: string): CSSProperties =>
  Object.fromEntries(
    s
      .split(";")
      .map((d) => d.trim())
      .filter(Boolean)
      .map((d) => {
        const i = d.indexOf(":");
        return [
          d
            .slice(0, i)
            .trim()
            .replace(/-([a-z])/g, (_, c) => c.toUpperCase()),
          d.slice(i + 1).trim(),
        ];
      }),
  );

const TILE = "#141920";
const EP: Record<AgentId, number[]> = {
  he: [35, 31, 52, 31],
  ne: [32, 34, 54, 34],
  ar: [35, 28, 52, 28],
  kr: [34, 30, 53, 30],
  xe: [36, 28, 51, 28],
  rn: [34, 42, 53, 42],
};
const DELAY: Record<AgentId, number> = { he: 0, ne: 1.1, ar: 2.3, kr: 0.6, xe: 1.7, rn: 2.9 };

type Pal = (typeof AGENTS)[AgentId];
const A = "position: absolute; ";
const layers = (agent: AgentId, p: Pal): [string, string?, string?][] => {
  const { main, light, deep } = p;
  switch (agent) {
    case "he":
      return [
        [
          `${A}left: 6px; top: 30px; width: 84px; height: 26px; border-radius: 50%; border: 2px solid transparent; border-top-color: ${deep}; transform: rotate(-16deg); box-sizing: border-box`,
        ],
        [
          `${A}left: 22px; top: 12px; width: 52px; height: 52px; border-radius: 50%; background: ${main}; box-shadow: inset -7px -7px 0 ${deep}`,
        ],
        [
          `${A}left: 31px; top: 20px; width: 12px; height: 7px; border-radius: 50%; background: ${light}; transform: rotate(-30deg)`,
        ],
        [
          `${A}left: 6px; top: 30px; width: 84px; height: 26px; border-radius: 50%; border: 2px solid transparent; border-bottom-color: ${light}; transform: rotate(-16deg); box-sizing: border-box`,
        ],
        [
          `${A}left: 8px; top: 50px; width: 9px; height: 9px; border-radius: 50%; background: ${light}; box-shadow: inset -2px -2px 0 ${deep}`,
        ],
        [
          `${A}left: 80px; top: 26px; width: 9px; height: 9px; border-radius: 50%; background: ${light}; box-shadow: inset -2px -2px 0 ${deep}`,
        ],
      ];
    case "ne":
      return [
        [
          `${A}left: 14px; top: 14px; width: 68px; height: 62px; border-radius: 24px; border: 6px solid ${main}; box-sizing: border-box`,
        ],
        [
          `${A}left: 20px; top: 20px; width: 56px; height: 50px; border-radius: 18px; border: 2px solid transparent; border-top-color: ${light}; box-sizing: border-box`,
        ],
        [`${A}left: 38px; top: 68px; width: 20px; height: 12px; background: ${TILE}`],
        [
          `${A}left: 31px; top: 69px; width: 9px; height: 8px; border-radius: 2px; background: #94A3B8; box-shadow: inset -2px -2px 0 #64748B`,
        ],
        [
          `${A}left: 56px; top: 69px; width: 9px; height: 8px; border-radius: 2px; background: #94A3B8; box-shadow: inset -2px -2px 0 #64748B`,
        ],
        [`${A}left: 34px; top: 77px; width: 2px; height: 9px; background: #64748B`],
        [`${A}left: 60px; top: 77px; width: 2px; height: 9px; background: #64748B`],
      ];
    case "ar":
      return [
        [
          `${A}left: 35px; top: 70px; width: 26px; height: 15px; border-radius: 2px 2px 6px 6px; background: repeating-linear-gradient(180deg, #CBD5E1 0px, #CBD5E1 3px, #94A3B8 3px, #94A3B8 5px)`,
        ],
        [
          `${A}left: 43px; top: 85px; width: 10px; height: 4px; border-radius: 0 0 4px 4px; background: #475569`,
        ],
        [
          `${A}left: 32px; top: 60px; width: 32px; height: 12px; background: ${deep}; clip-path: polygon(0 0, 100% 0, 85% 100%, 15% 100%)`,
        ],
        [
          `${A}left: 17px; top: 6px; width: 62px; height: 62px; border-radius: 50%; background: ${main}; box-shadow: inset -8px -8px 0 ${deep}`,
        ],
        [
          `${A}left: 34px; top: 24px; width: 26px; height: 26px; border-radius: 50%; background: ${light}`,
        ],
        [
          `${A}left: 25px; top: 14px; width: 11px; height: 24px; border-radius: 50%; border-left: 3px solid ${light}; transform: rotate(22deg)`,
        ],
      ];
    case "kr":
      return [
        [
          `${A}left: 14px; top: 10px; width: 68px; height: 74px; background: ${main}; clip-path: polygon(22% 0, 78% 0, 100% 32%, 50% 100%, 0 32%)`,
        ],
        [
          `${A}left: 14px; top: 10px; width: 68px; height: 24px; background: ${light}; clip-path: polygon(22% 0, 78% 0, 100% 100%, 0 100%)`,
        ],
        [
          `${A}left: 30px; top: 10px; width: 36px; height: 24px; background: #FFFFFF; opacity: 0.55; clip-path: polygon(0 0, 100% 0, 75% 100%, 25% 100%)`,
        ],
        [
          `${A}left: 48px; top: 34px; width: 34px; height: 50px; background: ${deep}; clip-path: polygon(0 100%, 100% 0, 0 0)`,
        ],
        [
          `${A}left: 74px; top: 6px; width: 14px; height: 3px; border-radius: 2px; background: #FFFFFF`,
        ],
        [
          `${A}left: 79.5px; top: 0.5px; width: 3px; height: 14px; border-radius: 2px; background: #FFFFFF`,
        ],
      ];
    case "xe":
      return [
        [
          `${A}left: 34px; top: 66px; width: 28px; height: 24px; background: ${light}; clip-path: polygon(0 0, 100% 0, 50% 100%)`,
        ],
        [
          `${A}left: 41px; top: 66px; width: 14px; height: 13px; background: #FFFFFF; clip-path: polygon(0 0, 100% 0, 50% 100%)`,
        ],
        [
          `${A}left: 14px; top: 44px; width: 14px; height: 22px; border-radius: 10px 2px 2px 10px; background: ${deep}; transform: skewY(20deg)`,
        ],
        [
          `${A}left: 68px; top: 44px; width: 14px; height: 22px; border-radius: 2px 10px 10px 2px; background: ${deep}; transform: skewY(-20deg)`,
        ],
        [
          `${A}left: 24px; top: 8px; width: 48px; height: 62px; border-radius: 24px 24px 18px 18px; background: ${main}; box-shadow: inset -7px -7px 0 ${deep}`,
        ],
        [
          `${A}left: 28px; top: 22px; width: 40px; height: 24px; border-radius: 12px; background: #0F1B33`,
        ],
        [
          `${A}left: 31px; top: 13px; width: 12px; height: 5px; border-radius: 3px; background: ${light}; transform: rotate(-18deg)`,
        ],
        [
          `${A}left: 36px; top: 53px; width: 24px; height: 10px; border-radius: 3px; background: ${deep}; display: flex; align-items: center; justify-content: center; font-family: Inter, sans-serif; font-weight: 800; font-size: 7px; color: #FFFFFF; letter-spacing: 0.04em`,
          "Xe",
        ],
      ];
    case "rn":
      return [
        [
          `${A}left: 18px; top: 24px; width: 60px; height: 58px; border-radius: 16px; background: ${main}; box-shadow: inset -8px -8px 0 ${deep}`,
        ],
        [
          `${A}left: 26px; top: 31px; width: 14px; height: 6px; border-radius: 3px; background: ${light}; transform: rotate(-18deg)`,
        ],
      ];
  }
};

export function Avatar({
  agent,
  status = "static",
  size = 96,
}: {
  agent: AgentId;
  status?: AvatarStatus;
  size?: number;
}) {
  const p = AGENTS[agent],
    sleep = status === "idle";
  const eye = (x: number, y: number): CSSProperties =>
    css(
      agent === "xe"
        ? sleep
          ? `${A}left: ${x}px; top: ${y + 4}px; width: 10px; height: 2px; border-radius: 1px; background: ${p.eye}; opacity: 0.6`
          : `${A}left: ${x}px; top: ${y + 2}px; width: 10px; height: 4px; border-radius: 2px; background: ${p.eye}`
        : sleep
          ? `${A}left: ${x}px; top: ${y + 6}px; width: 9px; height: 2.5px; border-radius: 2px; background: ${p.eye}`
          : `${A}left: ${x + 1}px; top: ${y + 1}px; width: 7px; height: 11px; border-radius: 4px; background: ${p.eye}; animation-delay: ${DELAY[agent]}s`,
    );
  const e = EP[agent],
    eyeCls = sleep || agent === "xe" ? undefined : "eyeblink";
  return (
    <span
      className="avatar"
      role="img"
      aria-label={`${p.name}${status === "static" ? "" : `, ${status}`}`}
      style={{
        position: "relative",
        display: "inline-block",
        width: size,
        height: size,
        flex: "none",
      }}
    >
      <span
        style={css(
          `position: absolute; left: 0; top: 0; width: 96px; height: 96px; transform-origin: 0 0; transform: scale(${size / 96})`,
        )}
        aria-hidden="true"
      >
        <span
          style={css(
            `${A}left: ${agent === "he" ? 32 : 18}px; top: 85px; width: ${agent === "he" ? 32 : 60}px; height: 8px; border-radius: 50%; background: rgba(0,0,0,0.35)`,
          )}
        />
        <span className={`st-${status}`} style={css(`${A}inset: 0`)}>
          {layers(agent, p).map(([s, txt]) => (
            <span key={s} style={css(s)}>
              {txt}
            </span>
          ))}
          {agent === "rn" && (
            <span
              className="spin"
              style={css(`${A}left: 4px; top: 10px; width: 88px; height: 86px`)}
            >
              <span
                style={css(
                  `${A}left: 40px; top: 0px; width: 7px; height: 7px; border-radius: 50%; background: ${p.main}`,
                )}
              />
              <span
                style={css(
                  `${A}left: 2px; top: 58px; width: 5px; height: 5px; border-radius: 50%; background: ${p.light}`,
                )}
              />
              <span
                style={css(
                  `${A}left: 80px; top: 56px; width: 5px; height: 5px; border-radius: 50%; background: ${p.light}`,
                )}
              />
            </span>
          )}
          <span className={eyeCls} style={eye(e[0], e[1])} />
          <span className={eyeCls} style={eye(e[2], e[3])} />
        </span>
        {status === "waiting" && (
          <span
            style={css(
              `${A}left: 68px; top: 0px; width: 28px; height: 28px; border-radius: 14px; background: #F5A524; border: 3px solid ${TILE}; box-sizing: border-box; display: flex; align-items: center; justify-content: center; font-family: Inter, sans-serif; font-weight: 800; font-size: 15px; color: #1A1204`,
            )}
          >
            !
          </span>
        )}
        {sleep && (
          <span
            className="zz"
            style={css(
              `${A}left: 76px; top: 0px; font-family: 'JetBrains Mono', monospace; font-weight: 700; font-size: 18px; color: #9CA6B3`,
            )}
          >
            z
          </span>
        )}
      </span>
    </span>
  );
}
