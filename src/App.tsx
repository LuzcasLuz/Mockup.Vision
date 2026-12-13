import React from 'react';
import { MotionConfig } from 'motion/react';
import { AppShell } from './components/AppShell';
import { Notifications } from './components/Notifications';

export const App: React.FC = () => {
  return (
    <MotionConfig reducedMotion="user">
      <AppShell />
      <Notifications />
    </MotionConfig>
  );
};

export default App;
