import 'zone.js';
import '@angular/compiler';
import { bootstrapApplication } from '@angular/platform-browser';
import { AppComponent } from './app/app.component.js';
import { appConfig } from './app/app.config.js';
import './styles.css';

bootstrapApplication(AppComponent, appConfig).catch((err) => {
  console.error(err);
});
