// SPDX-License-Identifier: MIT
// The embeddable /form bundle for L0189: the shared View (from @graffiticode/l0000-view, which
// loads the compiled data through the host's grant or relay) with L0189's Form.
import React from "react";
import { createRoot } from "react-dom/client";
import { View } from "@graffiticode/l0000-view";
import { Form } from "../src/Form";
import "../src/index.css";

const el = document.getElementById("root");
if (el) {
  createRoot(el).render(
    <React.StrictMode>
      <View Form={Form} />
    </React.StrictMode>,
  );
}
