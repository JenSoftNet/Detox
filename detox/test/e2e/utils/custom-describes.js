const { isRNNewArch } = require('../../../src/utils/rn-consts/rn-consts');

describe.skipIfCI = (title, fn) => {
  const isCI = process.env.CI === 'true';
  return isCI ? describe.skip(title, fn) : describe(title, fn);
};

describe.skipIfNewArchOnIOS = (title, fn) => {
  if (isRNNewArch && device.getPlatform() === 'ios') {
    console.warn('Skipping tests for new architecture, as there are issues related to the new architecture.');
    return describe.skip(title, fn);
  }
  return describe(title, fn);
};

// Pilot suites need a PromptHandler (an LLM service) of our own; skipped until we have one.
describe.forPilot = (description, fn) => {
  return describe.skip(`:ios: Pilot ${description}`, fn);
};
