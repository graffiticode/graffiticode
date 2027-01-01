// SPDX-License-Identifier: MIT
/**
 * L0189's Form: the software view and the brief's panels (R1 slice 5), or the compile errors
 * that stopped it. In the console's item preview a host answers the frame protocol (frames.ts),
 * and the form paints the selected frame's display (with its overrides, pins, baseline and
 * changes) and can change that frame's settings. Anywhere else it paints the View's own data, and
 * the panels are read-only. The frame display stays in this component's state: it is never passed
 * to the View's `apply`, so it never reaches a host's compile.
 */
import { useEffect, useMemo, useState } from "react";
import { exactOrigin, type CompileError, type FormProps } from "@graffiticode/l0000-view";
import { SoftwareView, isSoftwareView } from "./SoftwareView";
import { createFramesClient, hostLinkFromLocation, initialFrames, type FramesClient, type FramesHostLink } from "./frames";
import { Panels, highlightsOf } from "./Panels";

const defaultLink = () => (typeof window === "undefined" ? null : hostLinkFromLocation(window, exactOrigin));

export const Form = ({ state, host }: FormProps & { host?: FramesHostLink | null }) => {
  const link = useMemo(() => (host !== undefined ? host : defaultLink()), [host]);
  const [frames, setFrames] = useState(initialFrames);
  const [client, setClient] = useState<FramesClient | null>(null);
  useEffect(() => {
    if (!link) return;
    const c = createFramesClient(link, setFrames);
    setClient(c);
    return () => {
      c.dispose();
      setClient(null);
      setFrames(initialFrames);
    };
  }, [link]);

  const shown = frames.display && isSoftwareView(frames.display.data) ? frames.display.data : null;
  const errors: CompileError[] = state.errors ?? [];
  if (!shown && errors.length) {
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
  const data = shown ?? (isSoftwareView(state.data) ? state.data : null);
  if (!data) return null;
  return (
    <div className="l0189-form">
      <div className="l0189-scroll">
        <SoftwareView data={data} highlights={shown ? highlightsOf((data as any).changes, data) : {}} />
      </div>
      <Panels data={data} frames={frames} client={client} />
      <p className="l0189-note">
        Draw this view in Figma Design with the Graffiticode Figma plugin: open the plugin, sign in, and watch this item.
      </p>
    </div>
  );
};
