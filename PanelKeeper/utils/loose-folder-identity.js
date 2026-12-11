'use strict';

function folderBirthtime(stat) {
    if (!stat || !stat.isDirectory() || stat.isSymbolicLink()) return 0;
    return Number.isFinite(stat.birthtimeMs) && stat.birthtimeMs > 0
        ? Math.round(stat.birthtimeMs) : 0;
}

module.exports = { folderBirthtime };
