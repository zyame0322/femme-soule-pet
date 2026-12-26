// Single extension entry point. See docs/EXTENDING_INTERACTIONS.md.
const extensions = [];

export function registerInteractions(registry, options, installers = extensions) {
  for (const install of installers) {
    // One extension may register several actions before setup fails. Retain
    // their exact removers so a duplicate never disposes the original owner.
    const removers = [];
    const scoped = {
      ...registry,
      register(action) {
        const remove = registry.register(action);
        removers.push(remove);
        return remove;
      },
    };
    try {
      install(scoped, options);
    } catch (error) {
      for (const remove of removers.reverse()) remove();
      console.warn('[femme-soule-pet] 互动注册失败', install?.name, error);
    }
  }
}
