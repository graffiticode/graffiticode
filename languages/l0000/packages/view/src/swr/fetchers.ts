// SPDX-License-Identifier: MIT
import { postApiCompile, getApiDataLoad, type DataLoadSource } from "../lib/api";
import type { ParentGrant } from "../lib/parent-grant";

export const compile = async ({
  accessToken,
  previewGrant,
  id,
  data,
  generation,
  compileEndpoint,
}: {
  accessToken?: string;
  previewGrant?: ParentGrant;
  id: string;
  data: any;
  generation?: string;
  compileEndpoint?: string;
}) => {
  // Empty data → recompile the full id; otherwise recompile with the code id only. Not under
  // a preview grant: it authorizes exactly the chain it was minted for, byte for byte (the
  // api's grant-scope check), so the recompile names that chain and the api adds the form's
  // data to it.
  if (!previewGrant) {
    const index = Object.keys(data).length > 0 ? 1 : 2;
    id = id.split("+").slice(0, index).join("+");
  }
  return await postApiCompile({ accessToken, previewGrant, id, data, generation, compileEndpoint });
};

export const getData = async ({
  accessToken,
  previewGrant,
  id,
  connection,
  publication,
  handle,
  generation,
  generations,
  endpoint,
}: {
  accessToken?: string;
  previewGrant?: ParentGrant;
  id: string;
  connection?: string;
  publication?: string;
  handle?: string;
} & DataLoadSource) => {
  return await getApiDataLoad({ accessToken, previewGrant, id, connection, publication, handle, generation, generations, endpoint });
};
