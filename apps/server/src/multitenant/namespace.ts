export function namespace<T extends Rpc.DurableObjectBranded>(
  ns: DurableObjectNamespace<T>,
  installId: string,
): DurableObjectNamespace<T> {
  const issued = new WeakSet<DurableObjectId>();
  const idFromName = (name: string) => {
    const id = ns.idFromName(`${installId}:${name}`);
    issued.add(id);
    return id;
  };
  const reject = (): never => {
    throw new Error("Unscoped workspace ID");
  };
  return {
    idFromName,
    idFromString: reject,
    newUniqueId: reject,
    get(id, options) {
      if (!issued.has(id)) return reject();
      return ns.get(id, options);
    },
    getByName: (name, options) => ns.get(idFromName(name), options),
    jurisdiction: (region) => namespace(ns.jurisdiction(region), installId),
  };
}

// Match the hosted HOSTS parser and exclude the two platform principals.
export function validInstall(id: string) {
  return (
    typeof id === "string" &&
    /^i[a-z0-9]{11}$/.test(id) &&
    id !== "i000000admin" &&
    id !== "i00000signup"
  );
}
