build:
	gulp --cwd node_modules/gulp-npm-module-publisher build

.PHONY: test
test: build
	node --test --test-concurrency=1 test/*.test.cjs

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