import { defineDoc } from "@earendil-works/pi-durable";
import type { SkillsState } from "./types.ts";

export const SkillsDoc = defineDoc<SkillsState>({
  kind: "phoenix.skills",
  version: 1,
  scope: "session",
  initial: () => ({ usage: {}, drafts: {} }),
  checkpointWhen: () => false,
});
