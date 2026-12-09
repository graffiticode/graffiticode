// SPDX-License-Identifier: MIT
import { postApiCompile, getApiDataLoad, type DataLoadSource } from "../lib/api";

export const compile = async ({
  accessToken,
  id,
  data,
  generation,
  compileEndpoint,
}: {
  accessToken?: string;
  id: string;
  data: any;
  generation?: string;
  compileEndpoint?: string;
}) => {
  // Empty data → recompile the full id; otherwise recompile with the code id only.
  const index = Object.keys(data).length > 0 ? 1 : 2;
  id = id.split("+").slice(0, index).join("+");
  return await postApiCompile({ accessToken, id, data, generation, compileEndpoint });
};

export const getData = async ({
  accessToken,
  id,
  connection,
  publication,
  generation,
  generations,
  endpoint,
}: {
  accessToken?: string;
  id: string;
  connection?: string;
  publication?: string;
} & DataLoadSource) => {
  return await getApiDataLoad({ accessToken, id, connection, publication, generation, generations, endpoint });
};
