// Shared module dependencies configuration
export const MODULE_DEPENDENCIES: Record<string, string[]> = {
  "reconstruction": ["preprocessing"],
  "autotracking": ["reconstruction"],
  "buildMasks": ["reconstruction"],
  "trackBundles": ["reconstruction"],
  "lesionSegmentation": ["preprocessing"]
};
