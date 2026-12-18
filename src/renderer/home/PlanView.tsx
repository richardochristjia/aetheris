import type { ReactNode } from "react";
import { AnswerMarkdown } from "../AnswerMarkdown";
import type { PlanSections, PlanTabId } from "./plan-tabs";

const Label = ({ children }: { children: ReactNode }) => (
  <h4 className="hm-plan-label">{children}</h4>
);
const Chips = ({ files }: { files: string[] }) =>
  files.length > 0 && (
    <span className="hm-fchips">
      {files.map((f) => (
        <code key={f} className="hm-fchip">
          {f}
        </code>
      ))}
    </span>
  );

/** A rejected line reads "Label: why" or "Label — why"; only the label is struck through. */
function Rejected({ text }: { text: string }) {
  const cut = /\s—\s|:\s|\.\s/.exec(text)?.index ?? text.length;
  return (
    <li className="hm-rej">
      <span aria-hidden>✕</span>
      <span>
        <s>{text.slice(0, cut)}</s>
        {text.slice(cut)}
      </span>
    </li>
  );
}

function Body({ s, tab }: { s: PlanSections; tab: PlanTabId }) {
  const raw = {
    phases: s.phasesRaw,
    criteria: s.criteriaRaw,
    tests: s.testsRaw,
    decisions: s.decisionsRaw,
  }[tab as "phases"];
  if (raw) return <AnswerMarkdown text={raw} />;
  if (tab === "phases")
    return (
      <ol className="hm-steps-list">
        {s.phases.map((p, i) => (
          <li key={p.title}>
            <span className="hm-node">{i + 1}</span>
            <div>
              <b>{p.title}</b>
              {p.text && <AnswerMarkdown text={p.text} />}
              <Chips files={p.files} />
            </div>
          </li>
        ))}
      </ol>
    );
  if (tab === "criteria")
    return (
      <>
        <ul className="hm-checks">
          {s.criteria.map((c, i) => (
            <li key={c}>
              <span className="hm-box" aria-hidden />
              <span className="hm-num">{i + 1}</span>
              <AnswerMarkdown text={c} />
            </li>
          ))}
        </ul>
        {s.manual.length > 0 && (
          <>
            <Label>Manual checks</Label>
            <ul className="hm-checks">
              {s.manual.map((c) => (
                <li key={c}>
                  <span aria-hidden>👁</span>
                  <AnswerMarkdown text={c} />
                </li>
              ))}
            </ul>
          </>
        )}
      </>
    );
  if (tab === "tests" && s.tests)
    return (
      <table className="hm-table">
        <thead>
          <tr>
            <th>#</th>
            {s.tests.header.map((h) => (
              <th key={h}>{h}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {s.tests.rows.map((row) => (
            <tr key={row.join("|")}>
              <td className="hm-num">{s.tests && s.tests.rows.indexOf(row) + 1}</td>
              {row.map((cell, j) => (
                <td key={s.tests?.header[j] ?? cell} data-label={s.tests?.header[j]}>
                  {cell}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    );
  if (tab === "decisions")
    return (
      <>
        {s.decisions.map((d) => (
          <div className="hm-tile" key={d.text}>
            <p className="hm-keep">
              <span aria-hidden>✓</span>
              <span>
                <AnswerMarkdown text={d.text} />
              </span>
            </p>
            {d.rejected.length > 0 && (
              <ul className="hm-rejs">
                {d.rejected.map((r) => (
                  <Rejected key={r} text={r} />
                ))}
              </ul>
            )}
          </div>
        ))}
      </>
    );
  const o = s.overview;
  return (
    <>
      {o.problem && (
        <>
          <Label>Problem</Label>
          <div className="hm-tile">
            <AnswerMarkdown text={o.problem} />
          </div>
        </>
      )}
      {o.solution.length > 0 && (
        <>
          <Label>Solution</Label>
          <div className="hm-tiles">
            {o.solution.map((x, i) => (
              <div className="hm-tile" key={x.title + x.text}>
                <span className="hm-node">{i + 1}</span>
                <div>
                  {x.title && <b>{x.title}</b>}
                  <AnswerMarkdown text={x.text} />
                </div>
              </div>
            ))}
          </div>
        </>
      )}
      {s.files.length > 0 && (
        <>
          <Label>Touches</Label>
          {s.files.map((g) => (
            <div className="hm-touch" key={g.folder}>
              <span>{g.folder}</span>
              <Chips files={g.files} />
            </div>
          ))}
        </>
      )}
      {(o.probes || o.limits) && (
        <div className="hm-tiles">
          {o.probes && (
            <div className="hm-tile">
              <Label>Probes</Label>
              <AnswerMarkdown text={o.probes} />
            </div>
          )}
          {o.limits && (
            <div className="hm-tile">
              <Label>Known limits</Label>
              <AnswerMarkdown text={o.limits} />
            </div>
          )}
        </div>
      )}
      {o.record && (
        <>
          <Label>Record updates</Label>
          <AnswerMarkdown text={o.record} />
        </>
      )}
      {o.rest && <AnswerMarkdown text={o.rest} />}
    </>
  );
}

/** A plan card's body: tier chip, stats, tabs, and each tab drawn for its content. */
export function PlanView({
  sections: s,
  tab,
  onTab,
  id,
}: {
  sections: PlanSections;
  tab: PlanTabId;
  onTab(id: PlanTabId): void;
  /** Prefix for the tab and panel ids. */
  id: string;
}) {
  const shown = s.tabs.find((t) => t.id === tab)?.id ?? s.tabs[0]?.id ?? "overview";
  return (
    <>
      {(s.tier || s.stats.length > 0) && (
        <div className="hm-plan-head">
          {s.tier && <span className="hm-tier">Tier {s.tier}</span>}
          <span className="hm-stats">
            {s.stats.map((x) => (
              <span key={x.label}>
                <b>{x.value}</b> {x.label}
              </span>
            ))}
          </span>
        </div>
      )}
      {s.tabs.length > 1 && (
        <div className="hm-plan-tabs" role="tablist" aria-label="Plan sections">
          {s.tabs.map((t) => (
            <button
              key={t.id}
              type="button"
              className="hm-ptab"
              id={`${id}-${t.id}`}
              {...{
                role: "tab",
                "aria-selected": t.id === shown,
                "aria-controls": `${id}-panel`,
              }}
              onClick={() => onTab(t.id)}
            >
              {t.label}
              {t.count !== undefined && <span className="hm-ptab-n">{t.count}</span>}
            </button>
          ))}
        </div>
      )}
      <div
        id={`${id}-panel`}
        className="hm-plan-body"
        {...(s.tabs.length > 1 ? { role: "tabpanel", "aria-labelledby": `${id}-${shown}` } : {})}
      >
        <Body s={s} tab={shown} />
      </div>
    </>
  );
}
