import { setStyle, STYLES, useStyle } from "./style.ts";

/** Each design as a small drawing of its own screen. A tap switches the whole app. */
export function StylePicker() {
  const style = useStyle();
  return (
    <div className="style-picker" role="radiogroup" aria-label="Design">
      {STYLES.map(({ id, label }) => (
        <button
          key={id}
          type="button"
          role="radio"
          aria-checked={id === style}
          className="style-choice"
          onClick={() => setStyle(id)}
        >
          <span className={`style-tile style-tile--${id}`} data-style={id} aria-hidden="true">
            <i className="tile-top">
              <b />
              <b />
              <b />
            </i>
            {id === "modern" ? (
              <i className="tile-hello">
                <b />
                <b />
              </i>
            ) : (
              <i className="tile-talk">
                <b />
                <b />
                <b />
              </i>
            )}
            <i className="tile-box">
              <b />
            </i>
            {id === "modern" ? (
              <i className="tile-tabs">
                <b />
                <b />
                <b />
              </i>
            ) : null}
          </span>
          {label}
        </button>
      ))}
    </div>
  );
}
