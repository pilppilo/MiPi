import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import {
  ActionRow,
  ChoiceRow,
  DeleteRow,
  FieldRow,
  Group,
  ICONS,
  InfoRow,
  MaskedRow,
  Meter,
  NavRow,
  Pill,
  Segmented,
  SwitchRow,
} from "../src/client/settings-ui.tsx";

/** MIPI-130: the building blocks every Settings screen is made of. */
describe("settings building blocks", () => {
  it("names a group by its caption and puts the footnote under it", () => {
    const html = renderToStaticMarkup(
      <Group caption="Appearance" footnote="Each device keeps its own theme.">
        <InfoRow title="Theme" value="System" />
      </Group>,
    );
    expect(html).toMatch(
      /<h3 id="([^"]+)" class="ui-caption">Appearance<\/h3><div class="ui-group" role="group" aria-labelledby="\1">/,
    );
    expect(html).toContain('<p class="ui-footnote">Each device keeps its own theme.</p>');
    expect(html).toContain('<span class="ui-value">System</span>');
  });

  it("makes a whole row the button that opens a page, with the chevron", () => {
    const html = renderToStaticMarkup(
      <NavRow icon={ICONS.vault} title="Vault" value="3" current onClick={() => {}} />,
    );
    expect(html).toMatch(
      /^<button type="button" class="ui-row ui-row--button" aria-current="page">/,
    );
    expect(html).toContain('class="ui-icon"');
    expect(html).toContain('class="ui-chevron"');
  });

  it("gives a two-line row its second line, red when it reports an error", () => {
    const html = renderToStaticMarkup(
      <NavRow
        title="Anthropic"
        detail="Its model list could not be read"
        detailTone="danger"
        onClick={() => {}}
      />,
    );
    expect(html).toContain("ui-row--plain");
    expect(html).toContain(
      '<small class="ui-row-detail ui-row-detail--danger">Its model list could not be read</small>',
    );
  });

  it("opens the shared listbox from a choice row", () => {
    const html = renderToStaticMarkup(
      <ChoiceRow
        title="Thinking"
        value="medium"
        options={[{ value: "medium", label: "Medium" }]}
      />,
    );
    expect(html).toMatch(/^<button[^>]*ui-row--plain ui-row--choice[^>]*aria-haspopup="listbox"/);
    expect(html).toContain('class="choice-value">Medium</span>');
    expect(html).toContain('class="ui-choice-mark"');
  });

  it("puts role=switch on the whole row", () => {
    const html = renderToStaticMarkup(<SwitchRow title="Bitwarden" checked onChange={() => {}} />);
    expect(html).toMatch(/^<button type="button" role="switch" aria-checked="true"/);
    expect(html).toContain('class="ui-switch ui-switch--on"');
  });

  it("keeps a field's control without a box, after a short key", () => {
    const html = renderToStaticMarkup(
      <Group label="Secret">
        <FieldRow label="Name">
          <input name="name" />
        </FieldRow>
        <MaskedRow label="Value" value="••••" action="Replace" onAction={() => {}} />
        <ActionRow>Add secret</ActionRow>
      </Group>,
    );
    expect(html).toContain('aria-label="Secret"');
    expect(html).toContain('<span class="ui-key">Name</span><input name="name"/>');
    expect(html).toContain('<button type="button" class="ui-link">Replace</button>');
    expect(html).toContain("ui-row--action");
  });

  it("asks before it deletes: the first render is only the red row", () => {
    const html = renderToStaticMarkup(
      <DeleteRow label="Delete secret" name="GitHub token" onDelete={async () => {}} />,
    );
    expect(html).toContain("ui-group--danger");
    expect(html).toContain("Delete secret");
    expect(html).not.toContain("can't be undone");
  });

  it("marks the chosen segment and a primary pill", () => {
    const html = renderToStaticMarkup(
      <>
        <Segmented
          label="Theme"
          value="dark"
          options={[
            { id: "system", label: "System" },
            { id: "dark", label: "Dark" },
          ]}
          onChange={() => {}}
        />
        <Pill primary disabled>
          Save
        </Pill>
      </>,
    );
    expect(html).toContain('role="radiogroup" aria-label="Theme"');
    expect(html).toContain('role="radio" aria-checked="true">Dark');
    expect(html).toContain('class="ui-pill ui-pill--primary" disabled=""');
  });

  it("turns a meter amber from 80%", () => {
    expect(renderToStaticMarkup(<Meter label="Week" percent={91} />)).toContain(
      "ui-meter-fill--high",
    );
    expect(renderToStaticMarkup(<Meter label="Week" percent={38} />)).toContain(
      'aria-valuenow="38"',
    );
  });
});
