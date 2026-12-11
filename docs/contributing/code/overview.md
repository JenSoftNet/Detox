---
sidebar_label: Overview
---

# Code Changes Overview

Pull requests include tests and documentation for the change.

Pull requests and issues are on [GitHub].

## Repository Structure

Our GitHub repository is a monorepo, which means it contains multiple Detox-related projects and packages.

The main package is the Detox framework, which is the core of the project.
It contains the native code for iOS, as well as the JavaScript code.
The other projects are the Detox test app, example apps, and the Detox documentation website.

Here's a high-level overview of the repository structure:

- 📁 **detox** - The Detox framework
  - 📁 **ios** - The iOS native code, including native dependencies (e.g., DetoxSync)
  - 📁 **test** - The Detox self-test app: A full-feature React Native app for end-to-end testing Detox itself
    - 📁 **src** - The app's JavaScript code
    - 📁 **e2e** - The Detox self-tests
    - 📁 **integration** - Detox integration self-tests
  - 📁 **local-cli** - Detox CLI commands (e.g., `detox rebuild-framework-cache`, which rebuilds the iOS framework)
  - 📁 **runners** - The Detox runners, which are used to run the tests
  - 📁 **scripts** - Scripts for building the framework for publishing
  - 📁 **src** - The JavaScript source code of Detox. The include bundled JavaScript unit tests
- 📁 **website** - The documentation website of Detox (read more about our [documentation site docs])
- 📁 **docs** - The documentation of Detox, written in Markdown and published on the website
- 📁 **examples** - Example apps for Detox (for more information, check the [list of example projects])
- 📁 **scripts** - Scripts for building and testing Detox

[GitHub]: https://github.com/JenSoftNet/Detox
[documentation site docs]: ../documentation.md
[list of example projects]: ./example-projects.md
