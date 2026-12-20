/**
 * A signature: typed (the keyboard path, and the default) or drawn with a mouse, finger or stylus
 * (#361). A drawn signature still carries the typed full name it is signed as. The drawing is a
 * PNG data URL from the canvas; the server checks it (src/shared/agreements.ts checkSignature).
 */
import { useEffect, useId, useRef } from "react";
import type { PointerEvent as ReactPointerEvent, Ref } from "react";
import { onTabListKeyDown } from "./ui";

export type SignatureValue = { type: "typed" | "drawn"; text: string; image: string | null };

export type SignatureLabels = {
  typeTab: string;
  drawTab: string;
  typeLabel: string;
  drawLabel: string;
  drawHint: string;
  clear: string;
};

const WIDTH = 600;
const HEIGHT = 160;

export function SignaturePad({
  value,
  onChange,
  labels,
  invalid = null,
  errorId,
  nameRef,
}: {
  value: SignatureValue;
  onChange: (v: SignatureValue) => void;
  labels: SignatureLabels;
  /** The part an error message is about: marked aria-invalid and described by `errorId`. */
  invalid?: "name" | "drawing" | null;
  /** The id of the element with the error message. */
  errorId?: string;
  /** The full-name field, so the page can move focus to it. */
  nameRef?: Ref<HTMLInputElement>;
}) {
  const id = useId();
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const drawing = useRef(false);
  const last = useRef<{ x: number; y: number } | null>(null);
  /** Whether the canvas has a stroke (a ref: pointer events can outrun a render). */
  const hasInk = useRef(Boolean(value.image));
  const valueRef = useRef(value);
  useEffect(() => {
    valueRef.current = value;
  }, [value]);

  useEffect(() => {
    const ctx = canvasRef.current?.getContext("2d");
    if (!ctx) return;
    ctx.lineWidth = 2.5;
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    ctx.strokeStyle = "#0f172a";
    // Back on the Draw tab: show the drawing made before.
    const image = valueRef.current.image;
    if (value.type === "drawn" && image) {
      const img = new Image();
      img.onload = () => ctx.drawImage(img, 0, 0, WIDTH, HEIGHT);
      img.src = image;
    }
    hasInk.current = Boolean(image);
  }, [value.type]);

  const point = (e: ReactPointerEvent<HTMLCanvasElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    return {
      x: ((e.clientX - rect.left) / rect.width) * WIDTH,
      y: ((e.clientY - rect.top) / rect.height) * HEIGHT,
    };
  };

  const onDown = (e: ReactPointerEvent<HTMLCanvasElement>) => {
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
    drawing.current = true;
    last.current = point(e);
  };
  const onMove = (e: ReactPointerEvent<HTMLCanvasElement>) => {
    if (!drawing.current || !last.current) return;
    const ctx = e.currentTarget.getContext("2d");
    if (!ctx) return;
    const p = point(e);
    ctx.beginPath();
    ctx.moveTo(last.current.x, last.current.y);
    ctx.lineTo(p.x, p.y);
    ctx.stroke();
    last.current = p;
    hasInk.current = true;
  };
  const onUp = () => {
    if (!drawing.current) return;
    drawing.current = false;
    last.current = null;
    const canvas = canvasRef.current;
    if (canvas && hasInk.current)
      onChange({ ...value, type: "drawn", image: canvas.toDataURL("image/png") });
  };
  const clear = () => {
    const canvas = canvasRef.current;
    canvas?.getContext("2d")?.clearRect(0, 0, WIDTH, HEIGHT);
    hasInk.current = false;
    onChange({ ...value, image: null });
  };

  const tab = (type: "typed" | "drawn", label: string) => (
    <button
      type="button"
      role="tab"
      id={`${id}-${type}`}
      aria-selected={value.type === type}
      tabIndex={value.type === type ? 0 : -1}
      aria-controls={`${id}-panel`}
      className={`btn sm${value.type === type ? " primary" : ""}`}
      onClick={() => onChange({ ...value, type })}
    >
      {label}
    </button>
  );

  return (
    <div style={{ display: "grid", gap: 10 }}>
      <div
        role="tablist"
        aria-label={`${labels.typeTab} / ${labels.drawTab}`}
        onKeyDown={onTabListKeyDown}
        style={{ display: "flex", gap: 6 }}
      >
        {tab("typed", labels.typeTab)}
        {tab("drawn", labels.drawTab)}
      </div>
      <div id={`${id}-panel`} role="tabpanel" aria-labelledby={`${id}-${value.type}`}>
        <label
          htmlFor={`${id}-name`}
          style={{ display: "block", fontWeight: 600, fontSize: 13, marginBottom: 4 }}
        >
          {labels.typeLabel}
        </label>
        <input
          ref={nameRef}
          id={`${id}-name`}
          aria-invalid={invalid === "name" || undefined}
          aria-describedby={invalid === "name" ? errorId : undefined}
          className="input"
          autoComplete="name"
          value={value.text}
          maxLength={120}
          onChange={(e) => onChange({ ...value, text: e.target.value })}
        />
        {value.type === "typed" && value.text.trim() ? (
          <div
            aria-hidden="true"
            style={{
              marginTop: 10,
              padding: "6px 10px",
              borderBottom: "1.5px solid var(--text)",
              fontFamily: '"Brush Script MT", "Segoe Script", cursive',
              fontSize: 30,
              color: "var(--text)",
              maxWidth: 420,
            }}
          >
            {value.text}
          </div>
        ) : null}
        {value.type === "drawn" ? (
          <div style={{ marginTop: 10 }}>
            <div style={{ fontWeight: 600, fontSize: 13, marginBottom: 4 }} id={`${id}-draw`}>
              {labels.drawLabel}
            </div>
            <canvas
              ref={canvasRef}
              width={WIDTH}
              height={HEIGHT}
              role="img"
              aria-labelledby={`${id}-draw`}
              aria-describedby={
                invalid === "drawing" && errorId ? `${id}-hint ${errorId}` : `${id}-hint`
              }
              onPointerDown={onDown}
              onPointerMove={onMove}
              onPointerUp={onUp}
              onPointerCancel={onUp}
              onPointerLeave={onUp}
              style={{
                width: "100%",
                maxWidth: WIDTH,
                aspectRatio: `${WIDTH} / ${HEIGHT}`,
                border: "1px dashed var(--control-border)",
                borderRadius: 6,
                background: "#fff",
                touchAction: "none",
                cursor: "crosshair",
                display: "block",
              }}
            />
            <div
              style={{
                display: "flex",
                gap: 8,
                alignItems: "center",
                marginTop: 6,
                flexWrap: "wrap",
              }}
            >
              <span id={`${id}-hint`} className="muted" style={{ fontSize: 12.5, flex: 1 }}>
                {labels.drawHint}
              </span>
              <button type="button" className="btn sm" onClick={clear}>
                {labels.clear}
              </button>
            </div>
          </div>
        ) : null}
      </div>
    </div>
  );
}

/** What's missing before this signature can be sent: "name", "drawing", or null. */
export function signatureProblem(v: SignatureValue): "name" | "drawing" | null {
  if (v.text.trim().length < 2) return "name";
  if (v.type === "drawn" && !v.image) return "drawing";
  return null;
}
