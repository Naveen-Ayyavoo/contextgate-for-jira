import React from 'react';
import { Lozenge } from '@forge/react';
import {
  getItemStatusDisplay,
  getOverallStatusDisplay,
  getRequestStatusDisplay
} from '../issuePanelModel.js';

export const OverallStatusBadge = ({ status }) => {
  const display = getOverallStatusDisplay(status);
  return <Lozenge appearance={display.lozengeAppearance}>{display.label}</Lozenge>;
};

export const ItemStatusBadge = ({ status }) => {
  const display = getItemStatusDisplay(status);
  return <Lozenge appearance={display.appearance}>{display.label}</Lozenge>;
};

export const RequestStatusBadge = ({ status }) => {
  const display = getRequestStatusDisplay(status);
  return <Lozenge appearance={display.appearance}>{display.label}</Lozenge>;
};
