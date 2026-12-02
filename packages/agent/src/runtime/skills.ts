import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { PhoenixRuntime } from "../runtime.ts";
import type { SkillManager } from "../skills.ts";

/**
 * The skill surface (`/skill …`, `skill_list` … `skill_drafts`): thin delegators to the
 * SkillManager, extracted verbatim from the factory's returned object (#122 criterion 3).
 */
export function createSkillsApi(
  getSkillManager: () => SkillManager,
): Pick<
  PhoenixRuntime,
  | "listSkills"
  | "searchSkills"
  | "showSkill"
  | "invokeSkill"
  | "listSkillDrafts"
  | "showSkillDraft"
  | "approveSkillDraft"
  | "rejectSkillDraft"
> {
  return {
    listSkills() {
      return getSkillManager().list(BACKGROUND_CONTEXT);
    },

    searchSkills(query, limit = 8) {
      return getSkillManager().search(query, limit, BACKGROUND_CONTEXT);
    },

    async showSkill(name) {
      return (await getSkillManager().show(name, BACKGROUND_CONTEXT)).content;
    },

    invokeSkill(name, parameters = {}) {
      return getSkillManager().invoke(name, parameters, BACKGROUND_CONTEXT);
    },

    listSkillDrafts() {
      return getSkillManager().listDrafts(BACKGROUND_CONTEXT);
    },

    showSkillDraft(id) {
      return getSkillManager().showDraft(id);
    },

    approveSkillDraft(id, name) {
      return getSkillManager().approveDraft(id, name, BACKGROUND_CONTEXT);
    },

    rejectSkillDraft(id) {
      return getSkillManager().rejectDraft(id, BACKGROUND_CONTEXT);
    },
  };
}
