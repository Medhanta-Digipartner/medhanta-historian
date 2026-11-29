-- Source status codes are unsigned 32-bit (OPC UA StatusCode: Bad = 0x80000000 and up), so int4 is too small.
alter table samples alter column status type bigint;
