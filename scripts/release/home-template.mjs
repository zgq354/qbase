const requiredPlaceholders = ["VERSION", "CHANNEL", "CSS_VERSION", "JS_VERSION"];

export function renderHomeTemplate(template, { version, channel, cssVersion, jsVersion }) {
  for (const placeholder of requiredPlaceholders) {
    if (!template.includes(`{{${placeholder}}}`)) throw new Error(`Home template is missing {{${placeholder}}}`);
  }
  const rendered = template
    .replaceAll("{{VERSION}}", version.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;"))
    .replaceAll("{{CHANNEL}}", channel.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;"))
    .replaceAll("{{CSS_VERSION}}", cssVersion)
    .replaceAll("{{JS_VERSION}}", jsVersion);
  if (rendered.includes("{{")) throw new Error("Home template contains unresolved placeholders");
  return rendered;
}
