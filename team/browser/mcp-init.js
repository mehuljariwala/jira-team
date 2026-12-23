// Runs before every page load. Adapt these two paths to your app:
// FLAGS is the global object with the feature flags, TRACK the function every analytics event goes through.
(() => {
    const FLAGS = ['App', 'flags'];
    const TRACK = ['App', 'analytics', 'track'];
    let flags = {};
    try {
        flags = JSON.parse(localStorage.getItem('jtFlags') || '{}');
    } catch (e) {
        flags = {};
    }
    const root = window[FLAGS[0]] || {};
    let settings;
    Object.defineProperty(root, FLAGS[1], {
        configurable: true,
        enumerable: true,
        get() {
            return settings;
        },
        set(value) {
            settings = Object.assign({}, value, flags);
        }
    });
    window[FLAGS[0]] = root;
    window.__jtEvents = [];
    const timer = setInterval(() => {
        const owner = TRACK.slice(0, -1).reduce((object, key) => object && object[key], window);
        const name = TRACK[TRACK.length - 1];
        const original = owner && owner[name];
        if (!original) {
            return;
        }
        owner[name] = function (event, data) {
            window.__jtEvents.push(Object.assign({}, data, { name: event }));
            return original.apply(this, arguments);
        };
        clearInterval(timer);
    }, 20);
})();
