import { codemodeAvailability } from "./codemode/availability";
import { EXPERIMENTS, isExperimentStoredOn, type Availability, type ExperimentDefinition, type ExperimentId, type ExperimentSettings } from "./experiments";

const CHECKS: Record<ExperimentId, () => Availability> = {
  codemode: () => codemodeAvailability(),
  "auto-mode": () => ({ available: true }),
};

/** Whether the experiment can run on this device. */
export function experimentAvailability(id: ExperimentId): Availability {
  return CHECKS[id]();
}

/** On only when the stored value is `true` and the experiment can run here. */
export function isExperimentOn(settings: ExperimentSettings, id: ExperimentId): boolean {
  return isExperimentStoredOn(settings, id) && experimentAvailability(id).available;
}

/** The experiments that are on, in list order. */
export function experimentsOn(settings: ExperimentSettings, experiments: readonly ExperimentDefinition[] = EXPERIMENTS): ExperimentDefinition[] {
  return experiments.filter((experiment) => isExperimentOn(settings, experiment.id));
}
