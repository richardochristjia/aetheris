import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { ImageAttachment } from "../shared/session";

export function AttachmentGallery({
  taskId,
  images,
}: {
  taskId: string;
  images: ImageAttachment[];
}) {
  return (
    <section aria-label="Attached images" className="attachment-gallery">
      <h3>Attached images</h3>
      <ul>
        {images.map((image) => (
          <AttachmentPreview taskId={taskId} image={image} key={image.id} />
        ))}
      </ul>
    </section>
  );
}

function AttachmentPreview({ taskId, image }: { taskId: string; image: ImageAttachment }) {
  const { id, caption, name, format } = image;
  const title = caption ?? name;
  const [source, setSource] = useState<string | null>();
  const [trigger, setTrigger] = useState<HTMLButtonElement>();
  useEffect(() => {
    let current = true;
    void window.aetheris.readAttachment({ taskId, id }).then(
      (bytes) => {
        if (current) setSource(bytes ? `data:image/${format};base64,${bytes}` : null);
      },
      () => {
        if (current) setSource(null);
      },
    );
    return () => {
      current = false;
    };
  }, [taskId, id, format]);

  return (
    <li>
      <figure>
        {source ? (
          <button
            type="button"
            aria-label={`Enlarge ${title}`}
            onClick={(event) => setTrigger(event.currentTarget)}
          >
            <img src={source} alt="" onError={() => setSource(null)} />
          </button>
        ) : (
          <p role="status">{source === null ? "Image unavailable" : "Loading image…"}</p>
        )}
        <figcaption>{title}</figcaption>
      </figure>
      {trigger && source && (
        <AttachmentViewer
          title={title}
          source={source}
          width={Math.max(image.width, 320)}
          trigger={trigger}
          close={() => setTrigger(undefined)}
        />
      )}
    </li>
  );
}

function AttachmentViewer({
  title,
  source,
  width,
  trigger,
  close,
}: {
  title: string;
  source: string;
  width: number;
  trigger: HTMLButtonElement;
  close: () => void;
}) {
  const titleId = useId();
  const closeButton = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    const root = document.getElementById("root");
    const wasInert = root?.inert;
    if (root) root.inert = true;
    closeButton.current?.focus();
    return () => {
      if (root) root.inert = !!wasInert;
      trigger.focus();
    };
  }, [trigger]);
  // A click on the menu-bar count opens a card, which this would cover.
  useEffect(() => window.aetheris.onShowWaiting(close), [close]);
  // Portal keeps the viewer outside the scrolling card and the inert app root.
  return createPortal(
    <div className="attachment-layer">
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        className="attachment-viewer"
        onKeyDown={(event) => {
          event.stopPropagation();
          if (event.key === "Tab") event.preventDefault(); // Close is the only focus target.
          if (event.key === "Escape" && !event.nativeEvent.isComposing) {
            event.preventDefault();
            close();
          }
        }}
      >
        <header>
          <h2 id={titleId}>{title}</h2>
          <button
            type="button"
            ref={closeButton}
            className="attachment-viewer-close"
            onClick={close}
          >
            Close image
          </button>
        </header>
        <img className="attachment-viewer-image" src={source} alt={title} width={width} />
      </div>
    </div>,
    document.body,
  );
}
