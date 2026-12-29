import { buildTaskStorer } from "./tasks.js";
import { buildCompileStorer } from "./compile.js";
import { buildLangOverrideStorer } from "./lang-override.js";
import { buildArtifactStorer } from "./artifacts.js";
import { buildStageResultStorer } from "./stage-results.js";
import { buildStateStorer } from "./states.js";

export const createStorers = () => {
  const compileStorer = buildCompileStorer();
  const taskStorer = buildTaskStorer();
  const langOverrideStorer = buildLangOverrideStorer();
  const artifactStorer = buildArtifactStorer();
  const stageResultStorer = buildStageResultStorer();
  const stateStorer = buildStateStorer();
  return { compileStorer, taskStorer, langOverrideStorer, artifactStorer, stageResultStorer, stateStorer };
};
