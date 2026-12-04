import React from 'react';
import {createRoot} from 'react-dom/client';
import './style.css';
import './studio.css';
import './friendly.css';
import {App} from './App.tsx';

createRoot(document.getElementById('root')!).render(<App />);
