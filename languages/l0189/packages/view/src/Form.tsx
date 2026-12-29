// SPDX-License-Identifier: MIT
/**
 * L0189's Form: the compiled software view, or the compile errors that stopped it. Read-only in
 * R0: the view is resolved by the compiler, and the Figma plugin draws the same model into a
 * Figma Design frame.
 */
import type { CompileError, FormProps } from "@graffiticode/l0000-view";
import { SoftwareView, isSoftwareView } from "./SoftwareView";

export const Form = ({ state }: FormProps) => {
  const errors: CompileError[] = state.errors ?? [];
  if (errors.length) {
    return (
      <div className="l0189-form" role="alert">
        {errors.map((e, i) => (
          <p key={i} className="l0189-error">
            {e.message}
          </p>
        ))}
      </div>
    );
  }
  if (!isSoftwareView(state.data)) return null;
  return (
    <div className="l0189-form">
      <div className="l0189-scroll">
        <SoftwareView data={state.data} />
      </div>
      <p className="l0189-note">
        Draw this view in Figma Design with the Graffiticode Figma plugin: open the plugin, sign in, and watch this item.
      </p>
    </div>
  );
};
