import { UiBundle } from "../distribution/ui-bundle.js";

export class StaticUi extends UiBundle {
  serve(path: string) {
    const file = this.bundle?.files.get(path === "/" ? "index.html" : path.slice(1));
    if (!file) return;
    const headers = new Headers({ "Content-Type": file.mime, "Referrer-Policy": "no-referrer" });
    if (path === "/") {
      const styles = this.bundle!.styles.map((s) => " '" + s + "'").join("");
      headers.set(
        "Content-Security-Policy",
        "default-src 'none'; script-src 'self'; style-src 'self'" +
          styles +
          "; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'; worker-src 'none'",
      );
    } else if (file.immutable) headers.set("Cache-Control", "public, max-age=31536000, immutable");
    return new Response(new Uint8Array(file.bytes), { headers });
  }
}
