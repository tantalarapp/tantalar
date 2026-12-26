import { describe, expect, it } from "vitest";
import { availableVariables, STARTER_TEMPLATES } from "../src/shell/flow-model";

describe("starter template Failed download triage", () => {
  // The download clients and the server send these values with a failed download.
  const SENT = ["downloadId", "itemKey", "state", "progressPercent", "sizeBytes", "error"];
  const template = STARTER_TEMPLATES.find(entry => entry.id === "failed-download-triage")!;

  it("records the error of each failed download, without a check for a text that no client sends", () => {
    const { definition } = template.draft();
    expect(definition.steps.map(step => step.type)).toEqual(["action.tantalar.activity.note"]);
    expect(JSON.stringify(definition)).toContain("{{event.payload.error}}");
    expect(JSON.stringify(template.draft())).not.toMatch(/seeders/i);
  });
  it("offers and uses only the values that the event sends", () => {
    const draft = template.draft();
    const used = [...JSON.stringify(draft.definition).matchAll(/event\.payload\.(\w+)/g)].map(match => match[1]);
    const offered = availableVariables(draft.definition, draft.definition.steps[0]!.stepId).event
      .flatMap(name => /^event\.payload\.(\w+)$/.exec(name)?.[1] ?? []);
    expect(offered.length).toBeGreaterThan(0);
    for (const name of [...used, ...offered]) expect(SENT).toContain(name);
  });
});
