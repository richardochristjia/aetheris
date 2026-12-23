import { Children, type ReactNode } from "react";

export function CardFrame({
  header,
  children,
  footer,
  alternateBody,
  bodyId,
}: {
  header: ReactNode;
  children: ReactNode;
  footer?: ReactNode;
  alternateBody?: ReactNode;
  bodyId?: string;
}) {
  return (
    <div className="hm-frame">
      <header className="hm-frame-head">{header}</header>
      {/* biome-ignore lint/a11y/noNoninteractiveTabindex: allow keyboard scrolling even without focusable content */}
      <div className="hm-frame-body" id={bodyId} tabIndex={0}>
        {children}
      </div>
      {alternateBody}
      {footer}
    </div>
  );
}

export function CardFooter({
  above,
  leading,
  children,
  feedback,
}: {
  /** A row above the actions, such as a composer. */
  above?: ReactNode;
  leading?: ReactNode;
  children?: ReactNode;
  feedback?: ReactNode;
}) {
  const hasNext = Children.toArray(children).length > 0;
  if (!above && !leading && !hasNext && !feedback) return null;
  return (
    <footer className="hm-frame-foot">
      {feedback && <div className="hm-foot-feedback">{feedback}</div>}
      {above}
      {(leading || hasNext) && (
        <div className="hm-foot-actions">
          {leading && <div className="hm-foot-group">{leading}</div>}
          {hasNext && <div className="hm-foot-group hm-foot-next">{children}</div>}
        </div>
      )}
    </footer>
  );
}
