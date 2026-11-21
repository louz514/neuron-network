// Neuron Agent's loader does `(await import(pkg)).default`, which for a CommonJS
// module is `module.exports`, so export the manifest itself (not { default }).
const plugin = require("./dist/plugin.cjs");
module.exports = plugin.default;
module.exports.createNeuronPlugin = plugin.createNeuronPlugin;
