import { useId } from "react";
import type { NewTaskDraft } from "./model";

type Mode = NewTaskDraft["mode"];

export function WorkflowPicker({
  mode,
  onChange,
  unavailable,
  blocked,
  disabled,
}: {
  mode: Mode;
  onChange(mode: Mode): void;
  unavailable?: string;
  blocked?: string;
  disabled?: boolean;
}) {
  const id = useId();
  return (
    <fieldset className="workflow" disabled={disabled} aria-describedby={id}>
      <legend>Workflow</legend>
      <div className="seg">
        <label>
          <input
            type="radio"
            name={id}
            checked={mode === "ordinary"}
            onChange={() => onChange("ordinary")}
          />
          Ordinary
        </label>
        <label>
          <input
            type="radio"
            name={id}
            checked={mode === "forge"}
            disabled={Boolean(unavailable)}
            onChange={() => onChange("forge")}
          />
          Forge
        </label>
      </div>
      <p id={id} className="muted">
        {unavailable ??
          blocked ??
          (mode === "forge"
            ? "Review and approve a plan before coding."
            : "Start work without plan review.")}
      </p>
    </fieldset>
  );
}
