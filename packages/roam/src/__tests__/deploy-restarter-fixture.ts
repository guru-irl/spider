import type {RestarterPolicy} from '../deploy-ledger-policy';
export function idleRestarters():RestarterPolicy {
  return {channels:{login:[],retry:[],timer:[],target:[],router:[],watchdog:[],shell:[],recovery:[],resume:[],cron:[],side:[],keep:[]}};
}
