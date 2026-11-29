// Register map of the simulated AHU "old PLC" (sim/ahu_register_map.csv): what its documentation would give.
export const AHU_REGISTER_MAP = `address,name,type,scale,unit,function,description
0,RoomDP,int16,0.1,Pa,3,Room to corridor differential pressure
1,SupplyTemp,int16,0.1,degC,3,Supply air temperature
2,RoomTemp,int16,0.1,degC,3,Room temperature
3,RoomRH,uint16,0.1,%RH,3,Room relative humidity
4,Particles05,uint32,1,/m3,3,Particle count >=0.5 um per m3
6,Particles5,uint32,1,/m3,3,Particle count >=5 um per m3
8,FilterDP,uint16,1,Pa,3,Final filter differential pressure
9,FanSpeed,uint16,0.1,%,3,Supply fan speed
10,FanRunning,bool,1,,3,Supply fan running feedback
11,Airflow,uint16,1,m3/h,3,Supply airflow
12,Heartbeat,uint16,1,,3,PLC heartbeat counter (+1 per second)
`;
