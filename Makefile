NAME    := $(shell node -p "require('./package.json').name")
VERSION := $(shell node -p "require('./package.json').version")
VSIX    := $(NAME)-$(VERSION).vsix

.PHONY: all install clean test

all: $(VSIX)

$(VSIX): $(shell find src -name '*.ts') package.json esbuild.js tsconfig.json
	npm run package
	vsce package --no-dependencies

install: $(VSIX)
	cursor --install-extension $(VSIX)

test:
	npm test

clean:
	rm -f *.vsix
	rm -rf dist/
