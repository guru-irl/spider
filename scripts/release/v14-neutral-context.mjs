let context;
export function currentV14Context() {
  if (!context) throw new Error("v14-native-not-configured");
  return context;
}
export function setV14Context(value) {
  if (context) throw new Error("v14-helper-already-configured");
  context = value;
}
