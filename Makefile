build:
	gulp --cwd node_modules/gulp-npm-module-publisher build

.PHONY: test
test: build
	cd dist && node --input-type=module < ../test/node-entry.mjs

clean:
	gulp --cwd node_modules/gulp-npm-module-publisher clean

publish:
	gulp --cwd node_modules/gulp-npm-module-publisher publish

publish_patch:
	gulp --cwd node_modules/gulp-npm-module-publisher publish:patch

publish_minor:
	gulp --cwd node_modules/gulp-npm-module-publisher publish:minor

publish_major:
	gulp --cwd node_modules/gulp-npm-module-publisher publish:major