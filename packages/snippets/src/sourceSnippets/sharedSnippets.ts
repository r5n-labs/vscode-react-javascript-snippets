import { Placeholders } from '../types';

export const reactComponent = ["import React, { Component } from 'react';"];
export const react = ["import React from 'react';"];
export const reactPureComponent = [
  "import React, { PureComponent } from 'react';",
];
export const reactPropTypes = [
  "import React from 'react';",
  "import PropTypes from 'prop-types';",
];

export const reactWithReduxConnect = [
  "import React from 'react';",
  "import { connect } from 'react-redux';",
];

export const reactComponentWithReduxConnect = [
  "import React, { Component } from 'react';",
  "import { connect } from 'react-redux';",
];

export const reactWithMemo = ["import React, { memo } from 'react';"];

export const reduxComponentExport = [
  '',
  'const mapStateToProps = (state) => ({});',
  '',
  'const mapDispatchToProps = {};',
  '',
  `export default connect(mapStateToProps, mapDispatchToProps)(${Placeholders.ComponentName});`,
];

export const reduxTypeScriptComponentExport = [
  '',
  'const mapStateToProps = (_state: unknown) => ({});',
  '',
  'const mapDispatchToProps = {};',
  '',
  `export default connect(mapStateToProps, mapDispatchToProps)(${Placeholders.ComponentName});`,
];

export const innerComponent = [
  '  return (',
  `    ${Placeholders.ComponentWrapper}`,
  '  );',
];

export const innerComponentReturn = [
  '  render() {',
  '    return (',
  `      ${Placeholders.ComponentWrapper}`,
  '    );',
  '  }',
];

export const exportDefault = [
  '',
  `export default ${Placeholders.ComponentName};`,
];

export const propsTypeInterface = [Placeholders.TypeProps, ''];
export const stateTypeInterface = [Placeholders.TypeState, ''];
export const propsStateInterface = [
  ...propsTypeInterface,
  ...stateTypeInterface,
];
