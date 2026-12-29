#!/usr/bin/env node
// Checks a Detox server with server.nodes. Every node must answer "no matching device" for a
// model that no Mac has. Then the server must hand out one simulator more than its own Mac holds,
// so at least one comes from another node.
//   FARM_SERVER=ws://host:port FARM_TOKEN=... FARM_LOCAL_SLOTS=4 scripts/farm/check-nodes.js local m1pro
// Runs from a checkout with detox/dist built. `local` is the server's own Mac.
const { connect, DetoxErrorCode } = require('../../detox/client');

const names = process.argv.slice(2);
const { FARM_SERVER: url, FARM_TOKEN: token } = process.env;
const localSlots = Number(process.env.FARM_LOCAL_SLOTS);
const model = process.env.DETOX_IOS_MODEL || 'iPhone 17 Pro';

async function main() {
  if (!url || !token || !localSlots || names.length === 0) {
    throw new Error('set FARM_SERVER, FARM_TOKEN and FARM_LOCAL_SLOTS, and name the nodes');
  }
  const server = { url, headers: { Authorization: `Bearer ${token}` } };
  await checkAnswers(server);
  await checkAllocation(server);
}

async function checkAnswers(server) {
  const detox = await connect({ server });
  try {
    await detox.allocateDevice({ type: 'ios.simulator', device: { model: 'farm node check' } });
    throw new Error('the server allocated a device for a model that does not exist');
  } catch (err) {
    const answers = err.details?.nodes;
    if (!answers) throw err;
    for (const answer of answers) console.log(`${answer.node}: ${answer.message}`);
    const missing = names.filter(
      (name) => !answers.some((a) => a.node === name && a.code === DetoxErrorCode.DETOX_NO_MATCHING_DEVICE),
    );
    if (missing.length > 0) throw new Error(`no answer from: ${missing.join(', ')}`);
    console.log(`nodes reached: ${names.join(', ')}`);
  } finally {
    await detox.disconnect();
  }
}

// The disconnect releases the simulators.
async function checkAllocation(server) {
  const detox = await connect({ server, allocationTimeout: 120_000 });
  try {
    const count = localSlots + 1;
    await Promise.all(
      Array.from({ length: count }, () => detox.allocateDevice({ type: 'ios.simulator', device: { model } })),
    );
    console.log(`allocated ${count} simulators, ${localSlots} on the server's own Mac at most`);
  } finally {
    await detox.disconnect();
  }
}

main().catch((err) => {
  console.error(`check-nodes: ${err.message}`);
  process.exitCode = 1;
});
