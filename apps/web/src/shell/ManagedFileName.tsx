import { Fragment } from "react";

export const fileName = (path: string) => path.split(/[\\/]/).pop() ?? path;

/** The name of a library file. A long release name breaks after a separator, not inside a word. The tooltip gives the full path. */
export function ManagedFileName({ path, id }: { readonly path: string; readonly id?: string }) {
  return <div id={id} className="tantalar-managed-file manage-files__name" role="group" tabIndex={id ? -1 : undefined} aria-label={`File ${fileName(path)}`} title={path}>
    {fileName(path).split(/(?<=[._-])/).map((part, index) => <Fragment key={index}>{index ? <wbr /> : null}{part}</Fragment>)}
  </div>;
}
